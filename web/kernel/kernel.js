// The kernel: process table, cooperative scheduler, signals, fork/exec/exit
// and the syscall entry point that every wasm process imports.
//
// Each process is a WebAssembly instance (BusyBox, compiled against musl
// with a wasm32 Linux syscall ABI and instrumented with Binaryen Asyncify).
// All processes run on one JS thread. A syscall that must wait unwinds the
// wasm stack with Asyncify and the scheduler runs something else; when the
// process is woken the stack is rewound and the syscall retried. fork copies
// linear memory (including the unwound stack) into a new instance;
// setjmp/longjmp snapshot and restore the unwound stack.

import { E, SYS, SIG, NSIG, SIG_DFL, SIG_IGN, SA, CLD, S, O } from './constants.js';
import { VFS, KError, fail, isReg, isDir } from './vfs.js';
import { Process, MM } from './process.js';
import { WaitQueue, Block, enc, dec, hide } from './sched.js';

export const ASYNC_SIZE = 256 * 1024;

// compiled module -> the bytes it was compiled from (snapshots save processes by these)
export const moduleSource = new WeakMap();

export class ProcExit extends Error { constructor() { super('process exit'); } }
export class ExecDone extends Error { constructor() { super('exec'); } }
export class LongJump extends Error {
  constructor(id, val) { super('longjmp'); this.id = id; this.val = val; }
}

export const UNWOUND = Symbol('unwound');  // handler already started an unwind

const bit = (sig) => 1n << BigInt(sig - 1);
const UNBLOCKABLE = bit(SIG.KILL) | bit(SIG.STOP);
const STOP_SIGS = bit(SIG.STOP) | bit(SIG.TSTP) | bit(SIG.TTIN) | bit(SIG.TTOU);

export function defaultAction(sig) {
  switch (sig) {
    case SIG.CHLD: case SIG.URG: case SIG.WINCH: return 'ign';
    case SIG.CONT: return 'cont';
    case SIG.STOP: case SIG.TSTP: case SIG.TTIN: case SIG.TTOU: return 'stop';
    case SIG.QUIT: case SIG.ILL: case SIG.TRAP: case SIG.ABRT: case SIG.BUS:
    case SIG.FPE: case SIG.SEGV: case SIG.XCPU: case SIG.XFSZ: case SIG.SYS: return 'core';
  }
  return sig >= 32 && sig <= 64 ? 'term' : 'term';
}

export class Kernel {
  constructor(opts = {}) {
    this.opts = opts;
    this.vfs = new VFS();
    this.procs = new Map();
    this.nextPid = 1;
    this.runq = [];
    this.current = null;
    this.scheduled = false;
    this.halted = false;
    this.bootPerf = (typeof performance !== 'undefined' ? performance.now() : Date.now());
    this.clockOffsetMs = 0;
    this.hostname = '(none)';
    this.domainname = '(none)';
    this.sliceStart = 0;
    this.sliceMs = opts.sliceMs || 12;
    this.sjCounter = 0;
    this.handlers = [];
    this.klog = [];               // kernel log ring for dmesg / syslog()
    this.swaps = [];
    this.timezone = { minuteswest: 0, dsttime: 0 };
    this.onHalt = opts.onHalt || (() => {});
    this.setTimeout = opts.setTimeout || ((f, ms) => setTimeout(f, ms));
    for (const [name, num] of Object.entries(SYS)) {
      const h = this['sys_' + name];
      if (h) this.handlers[num] = h;
    }
  }

  uptimeMs() {
    const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
    return now - this.bootPerf;
  }
  realtimeMs() { return Date.now() + this.clockOffsetMs; }

  log(level, msg) {
    const t = this.uptimeMs() / 1000;
    this.klog.push({ level, t, msg });
    if (this.klog.length > 2000) this.klog.shift();
  }

  defaultRlimit(res) {
    const INF = 0xffffffff;
    switch (res) {
      case 7: return [1024, 4096];        // NOFILE
      case 3: return [8388608, INF];      // STACK
      case 4: return [0, INF];            // CORE
      case 6: return [3812, 3812];        // NPROC
      case 8: return [65536, 65536];      // MEMLOCK
      case 11: return [3812, 3812];       // SIGPENDING
      case 12: return [819200, 819200];   // MSGQUEUE
      default: return [INF, INF];
    }
  }

  // --- permissions ---------------------------------------------------------
  // mask: 4 read, 2 write, 1 exec/search. Uses fsuid/fsgid (== euid/egid).
  permission(p, inode, mask, real = false) {
    const uid = real ? p.uid : p.fsuid;
    const gid = real ? p.gid : p.fsgid;
    const mode = inode.mode;
    if (uid === 0) {
      if (mask & 1) return isDir(mode) || (mode & 0o111) !== 0;
      return true;
    }
    let bits;
    if (inode.uid === uid) bits = (mode >> 6) & 7;
    else if (inode.gid === gid || p.groups.includes(inode.gid)) bits = (mode >> 3) & 7;
    else bits = mode & 7;
    return (bits & mask) === mask;
  }

  // --- process table ---------------------------------------------------------
  allocPid() {
    for (let i = 0; i < 32768; i++) {
      const pid = this.nextPid++;
      if (this.nextPid > 32768) this.nextPid = 300;
      if (!this.procs.has(pid) && ![...this.procs.values()].some(p => p.pgid === pid || p.sid === pid)) return pid;
    }
    fail(E.EAGAIN);
  }

  enqueue(p) {
    if (p.queued || p.state !== 'R' || p.stopped) return;
    p.queued = true;
    this.runq.push(p);
    this.schedule();
  }

  wake(p) {
    for (const q of p.waitQueues) q.remove(p);
    p.waitQueues = [];
    if (p.waitTimer) { clearTimeout(p.waitTimer); p.waitTimer = null; }
    p.waitDeadline = null;
    if (p.state === 'S') { p.state = 'R'; this.enqueue(p); }
  }

  schedule() {
    if (this.scheduled || this.halted) return;
    this.scheduled = true;
    this.setTimeout(() => this.runSlice(), 0);
  }

  runSlice() {
    this.scheduled = false;
    const deadline = this.uptimeMs() + 30;
    while ((this.runq.length || this.netQ?.length) && !this.halted) {
      if (this.netQ?.length) this.netRun();      // network softirq
      if (!this.runq.length) break;
      const p = this.runq.shift();
      p.queued = false;
      if (p.state !== 'R' || p.stopped) continue;
      this.runProcess(p);
      if (this.uptimeMs() > deadline) break;
    }
    this.flushOutput?.();
    if (this.runq.length) this.schedule();
  }

  // Run p until it blocks, yields, stops or exits.
  runProcess(p) {
    this.current = p;
    this.sliceStart = this.uptimeMs();
    const t0 = this.sliceStart;
    for (;;) {
      try {
        if (!p.started) {
          p.started = true;
          p.exports._start();
        } else {
          p.rewinding = true;
          p.exports.asyncify_start_rewind(p.asyncBuf);
          p.exports._start();
        }
        if (p.exports.asyncify_get_state() === 1) {
          p.exports.asyncify_stop_unwind();
          const reason = p.unwindReason;
          p.unwindReason = null;
          if (reason === 'setjmp') { this.finishSetjmp(p); if (this.sliceOver()) { this.requeue(p); break; } continue; }
          if (reason === 'fork') { this.finishFork(p); continue; }
          if (reason === 'yield') { this.requeue(p); break; }
          break;   // block / stop
        }
        // _start returned without exit(): treat as exit(0)
        this.doExit(p, { code: 0 });
      } catch (e) {
        if (e instanceof ProcExit) break;
        if (e instanceof ExecDone) continue;
        if (e instanceof LongJump) {
          if (this.restoreLongjmp(p, e)) continue;
          this.crash(p, SIG.SEGV, 'longjmp to invalid jmp_buf');
          break;
        }
        if (e instanceof KError) { this.crash(p, SIG.SEGV, 'kernel error ' + e.errno); break; }
        if (e instanceof WebAssembly.RuntimeError || e instanceof RangeError) {
          const m = String(e.message);
          let sig = SIG.SEGV;
          if (/unreachable/.test(m)) sig = SIG.ILL;
          else if (/divide by zero|integer overflow|remainder by zero/.test(m)) sig = SIG.FPE;
          this.crash(p, sig, m);
          break;
        }
        // kernel bug: report it and kill the process rather than the kernel
        this.log(3, `BUG: pid ${p.pid} (${p.comm}): ${e && e.stack || e}`);
        if (this.opts.debug) console.error(e);
        this.crash(p, SIG.SEGV, String(e));
        break;
      }
    }
    p.cpuMs += this.uptimeMs() - t0;
    this.current = null;
  }

  sliceOver() { return this.uptimeMs() - this.sliceStart > this.sliceMs; }
  requeue(p) { p.state = 'R'; this.enqueue(p); }

  crash(p, sig, why) {
    if (p.state === 'Z') return;
    if (this.opts.debug) console.error(`[kernel] pid ${p.pid} (${p.comm}) killed by signal ${sig}: ${why}`);
    this.log(6, `${p.comm}[${p.pid}]: ${why}`);
    try { this.doExit(p, { signal: sig, core: sig !== SIG.KILL }); } catch (e) { if (!(e instanceof ProcExit)) throw e; }
  }

  startUnwind(p, reason) {
    const b = p.asyncBuf;
    p.dv.setUint32(b, b + 8, true);
    p.dv.setUint32(b + 4, b + ASYNC_SIZE, true);
    p.unwindReason = reason;
    p.exports.asyncify_start_unwind(b);
  }

  // --- the syscall entry point ------------------------------------------------
  syscallEntry(p, n, a, b, c, d, e, f) {
    if (p.rewinding) {
      p.exports.asyncify_stop_rewind();
      p.rewinding = false;
      const r = p.resume;
      p.resume = null;
      if (r && r.kind === 'value') return r.value;
      // otherwise: retry the syscall
    }
    return this.dispatch(p, n, a, b, c, d, e, f);
  }

  dispatch(p, n, a, b, c, d, e, f) {
    let r;
    try {
      const h = this.handlers[n];
      if (h) r = h.call(this, p, a, b, c, d, e, f);
      else {
        if (this.opts.debug) console.warn(`[kernel] unimplemented syscall ${n} from ${p.comm}`);
        r = -E.ENOSYS;
      }
    } catch (err) {
      if (err instanceof KError) r = -err.errno;
      else throw err;
    }
    if (r instanceof Block) return this.sleep(p, r, n, [a, b, c, d, e, f]);
    if (r === UNWOUND) return 0;
    p.sysState = null;
    if (p.pending !== 0n && this.deliverable(p)) {
      const res = this.deliverSignals(p);
      if (res === 'stop') return this.suspendWithValue(p, r);
    }
    if (this.sliceOver() && this.runq.length > 0 && p.handlerDepth === 0) {
      p.resume = { kind: 'value', value: r };
      this.startUnwind(p, 'yield');
      return 0;
    }
    return r;
  }

  // Stop now; retry the syscall when continued.
  suspendRetry(p) {
    p.resume = { kind: 'retry' };
    p.state = 'S';
    this.startUnwind(p, 'stop');
    return UNWOUND;
  }

  suspendWithValue(p, value) {
    p.resume = { kind: 'value', value };
    p.state = 'S';
    this.startUnwind(p, 'stop');
    return 0;
  }

  // A handler returned a Block: sleep (or get interrupted by a signal).
  sleep(p, blk, n, args) {
    if (p.pending !== 0n && this.deliverable(p)) {
      const res = this.deliverSignals(p);
      if (res === 'stop') {
        p.resume = { kind: 'retry' };
        p.state = 'S';
        this.startUnwind(p, 'stop');
        return 0;
      }
      if (res === 'restart' && !blk.noRestart) {
        return this.dispatch(p, n, ...args);
      }
      if (res !== 'none') {
        p.sysState = null;
        return -E.EINTR;
      }
    }
    if (p.handlerDepth > 0) { p.sysState = null; return -E.EINTR; }
    p.state = 'S';
    for (const q of blk.queues) q.add(p);
    if (blk.timeoutMs >= 0) this.armSleepTimer(p, blk.timeoutMs);
    p.resume = { kind: 'retry' };
    this.startUnwind(p, 'block');
    return 0;
  }

  armSleepTimer(p, ms) {
    p.waitDeadline = this.uptimeMs() + ms;
    hide(p, 'waitTimer', this.setTimeout(() => { p.waitTimer = null; p.waitDeadline = null; this.wake(p); }, Math.max(0, ms)));
  }

  block(queues, timeoutMs = -1, noRestart = false) {
    const b = new Block(queues, timeoutMs);
    b.noRestart = noRestart;
    return b;
  }

  // --- signals ---------------------------------------------------------------
  deliverable(p) {
    return (p.pending & (~p.sigmask | UNBLOCKABLE)) !== 0n;
  }

  // Deliver pending signals to the running process (at a syscall boundary).
  // Returns 'none' | 'restart' | 'eintr' | 'stop'.
  deliverSignals(p) {
    let delivered = false, restart = true;
    for (let guard = 0; guard < 128; guard++) {
      const ready = p.pending & (~p.sigmask | UNBLOCKABLE);
      if (ready === 0n) break;
      let sig = 1;
      while (!(ready & bit(sig))) sig++;
      p.pending &= ~bit(sig);
      const act = p.sigactions[sig];
      if (sig !== SIG.KILL && sig !== SIG.STOP && act.handler === SIG_IGN) continue;
      if (sig === SIG.KILL || sig === SIG.STOP || act.handler === SIG_DFL) {
        const da = defaultAction(sig);
        if (da === 'ign' || da === 'cont') continue;
        if (da === 'stop') { this.stopProcess(p, sig); return 'stop'; }
        this.doExit(p, { signal: sig, core: da === 'core' });   // throws for current
        return 'eintr';
      }
      delivered = true;
      if (!(act.flags & SA.RESTART)) restart = false;
      this.invokeHandler(p, sig, act);
    }
    if (!delivered) return 'none';
    return restart ? 'restart' : 'eintr';
  }

  invokeHandler(p, sig, act) {
    const oldMask = p.sigmask;
    let m = p.sigmask | act.mask;
    if (!(act.flags & SA.NODEFER)) m |= bit(sig);
    p.sigmask = m & ~UNBLOCKABLE;
    const handler = act.handler;
    const flags = act.flags;
    if (flags & SA.RESETHAND) p.sigactions[sig] = { handler: 0, flags: 0, mask: 0n };
    const fn = p.exports.__indirect_function_table.get(handler);
    if (!fn) { this.doExit(p, { signal: SIG.SEGV, core: true }); return; }
    p.handlerDepth++;
    try {
      if (flags & SA.SIGINFO) {
        const si = p.scratch;
        p.zero(si, 128);
        p.wi32(si, sig);
        const info = p.siginfo?.[sig];
        if (info) { p.wi32(si + 8, info.code || 0); p.wi32(si + 12, info.pid || 0); p.wi32(si + 16, info.uid || 0); p.wi32(si + 20, info.status || 0); }
        fn(sig, si, 0);
      } else {
        fn(sig);
      }
    } finally {
      p.handlerDepth--;
    }
    p.sigmask = oldMask;
  }

  stopProcess(p, sig) {
    if (p.stopped || p.state === 'Z') return;
    p.stopped = true;
    p.stopSig = sig;
    p.stopReported = false;
    this.notifyParent(p, CLD.STOPPED, sig);
  }

  continueProcess(p) {
    p.pending &= ~STOP_SIGS;
    if (!p.stopped) return;
    p.stopped = false;
    p.contReported = false;
    this.notifyParent(p, CLD.CONTINUED, SIG.CONT);
    if (p.state === 'S') this.wake(p);
    else this.enqueue(p);
  }

  notifyParent(p, code, status) {
    const parent = this.procs.get(p.ppid);
    if (!parent || parent.state === 'Z') return;
    const pact = parent.sigactions[SIG.CHLD];
    const quiet = (code === CLD.STOPPED || code === CLD.CONTINUED) && (pact.flags & SA.NOCLDSTOP);
    if (!quiet) this.sendSignal(parent, SIG.CHLD, { code, pid: p.pid, uid: p.uid, status });
    parent.childQ.wakeAll(this);
  }

  // Post a signal. Handles immediate default actions for non-running targets.
  sendSignal(t, sig, info = null) {
    if (!t || t.state === 'Z' || sig === 0) return;
    if (sig === SIG.KILL) {
      if (t.stopped) t.stopped = false;
      this.doExit(t, { signal: SIG.KILL, core: false });
      return;
    }
    if (sig === SIG.CONT) this.continueProcess(t);
    if (bit(sig) & STOP_SIGS) t.pending &= ~bit(SIG.CONT);
    const act = t.sigactions[sig];
    const blocked = (t.sigmask & bit(sig)) !== 0n && sig !== SIG.STOP;
    // Like the kernel's sig_ignored(): a blocked signal is never discarded,
    // since sigtimedwait() may collect it or the handler may change.
    if (sig !== SIG.STOP && !blocked) {
      if (act.handler === SIG_IGN) return;
      if (act.handler === SIG_DFL) {
        const da = defaultAction(sig);
        if (da === 'ign' || da === 'cont') return;
      }
    }
    if (info) { (t.siginfo ||= {})[sig] = info; }
    t.pending |= bit(sig);
    if (blocked) {
      if (t.sigwaitSet && (t.sigwaitSet & bit(sig)) && t.state === 'S') this.wake(t);
      return;
    }
    if (t !== this.current) {
      const isDefault = sig === SIG.STOP || act.handler === SIG_DFL;
      if (isDefault) {
        const da = defaultAction(sig);
        t.pending &= ~bit(sig);
        if (da === 'stop') { this.stopProcess(t, sig); return; }
        this.doExit(t, { signal: sig, core: da === 'core' });
        return;
      }
      if (t.state === 'S') this.wake(t);
    }
  }

  signalPgrp(pgid, sig, info) {
    for (const p of [...this.procs.values()]) if (p.pgid === pgid && p.state !== 'Z') this.sendSignal(p, sig, info);
  }

  // --- process lifecycle -------------------------------------------------------
  makeInstance(p, module) {
    const imports = {
      env: { __syscall: (n, a, b, c, d, e, f) => this.syscallEntry(p, n, a, b, c, d, e, f) },
    };
    return new WebAssembly.Instance(module, imports);
  }

  getModule(ino) {
    if (ino.wasmModule && ino.wasmData === ino.data && ino.wasmSize === ino.size) return ino.wasmModule;
    const bytes = ino.contentBytes();
    const m = new WebAssembly.Module(bytes);
    moduleSource.set(m, bytes);
    const exps = WebAssembly.Module.exports(m).map(x => x.name);
    for (const need of ['_start', 'memory', 'asyncify_start_unwind', '__stack_pointer', '__indirect_function_table']) {
      if (!exps.includes(need)) fail(E.ENOEXEC);
    }
    ino.wasmModule = m; ino.wasmData = ino.data; ino.wasmSize = ino.size;
    return m;
  }

  installImage(p, module) {
    const inst = this.makeInstance(p, module);
    p.module = module;
    p.instance = inst;
    p.exports = inst.exports;
    p.memory = inst.exports.memory;
    p._buf = null;
    p.mm = new MM(p.memory, inst.exports.__heap_base.value);
    p.asyncBuf = p.mm.alloc(ASYNC_SIZE);
    p.scratch = p.mm.alloc(4096);
    if (!p.asyncBuf || !p.scratch) fail(E.ENOMEM);
    p.sj = new Map();
    p.started = false;
    p.rewinding = false;
    p.resume = null;
    p.unwindReason = null;
    p.handlerDepth = 0;
  }

  // execve(): replaces the image of p. Throws ExecDone on success.
  exec(p, path, argv, envp, depth = 0) {
    const ino = this.vfs.resolve(p, p.cwd, path, true);
    if (isDir(ino.mode)) fail(E.EACCES);
    if (!isReg(ino.mode)) fail(E.EACCES);
    if (!this.permission(p, ino, 1)) fail(E.EACCES);
    if (ino.fs.noexec) fail(E.EACCES);
    const data = ino.contentBytes();
    if (data.length >= 2 && data[0] === 0x23 && data[1] === 0x21) {
      if (depth > 4) fail(E.ELOOP);
      let end = data.indexOf(10);
      if (end < 0) end = Math.min(data.length, 256);
      const line = dec.decode(data.subarray(2, Math.min(end, 258))).replace(/\r$/, '').trim();
      if (!line) fail(E.ENOEXEC);
      const sp = line.search(/[ \t]/);
      const interp = sp < 0 ? line : line.slice(0, sp);
      const arg = sp < 0 ? '' : line.slice(sp).trim();
      const nargv = [interp, ...(arg ? [arg] : []), path, ...argv.slice(1)];
      return this.exec(p, interp, nargv, envp, depth + 1);
    }
    if (!(data.length >= 4 && data[0] === 0 && data[1] === 0x61 && data[2] === 0x73 && data[3] === 0x6d)) fail(E.ENOEXEC);
    const module = this.getModule(ino);
    // point of no return
    this.installImage(p, module);
    for (const [fd, ent] of [...p.fds]) if (ent.cloexec) this.closeFd(p, fd);
    for (let s = 1; s < NSIG; s++) {
      const a = p.sigactions[s];
      if (a.handler !== SIG_IGN) p.sigactions[s] = { handler: SIG_DFL, flags: 0, mask: 0n };
    }
    p.secure = false;
    if (ino.mode & S.ISUID && !ino.fs.nosuid) { p.euid = p.suid = p.fsuid = ino.uid; p.secure = p.euid !== p.uid; }
    if (ino.mode & S.ISGID && !ino.fs.nosuid) { p.egid = p.sgid = p.fsgid = ino.gid; p.secure ||= p.egid !== p.gid; }
    p.argv = argv;
    p.envp = envp;
    p.exe = ino;
    p.exePath = path.startsWith('/') ? path : (this.vfs.pathOf(p, p.cwd) + '/' + path).replace(/\/+/g, '/');
    p.comm = (path.split('/').pop() || '').slice(0, 15);
    p.execed = true;
    if (p === this.current) throw new ExecDone();
  }

  // Spawn a process from the kernel (pid 1).
  spawnInit(path, argv, envp) {
    const p = new Process(this, this.allocPid());
    p.root = this.vfs.rootMount.root;
    p.cwd = p.root;
    this.procs.set(p.pid, p);
    for (let i = 0; i < 3; i++) if (this.consoleFile) { this.consoleFile.refs++; p.fds.set(i, { file: this.consoleFile, cloexec: false }); }
    this.exec(p, path, argv, envp);
    p.state = 'R';
    this.enqueue(p);
    return p;
  }

  finishFork(parent) {
    const c = new Process(this, this.allocPid());
    c.ppid = parent.pid;
    c.pgid = parent.pgid; c.sid = parent.sid;
    c.uid = parent.uid; c.euid = parent.euid; c.suid = parent.suid; c.fsuid = parent.fsuid;
    c.gid = parent.gid; c.egid = parent.egid; c.sgid = parent.sgid; c.fsgid = parent.fsgid;
    c.groups = parent.groups.slice();
    c.umask = parent.umask;
    c.root = parent.root; c.cwd = parent.cwd;
    for (const [fd, ent] of parent.fds) { ent.file.refs++; c.fds.set(fd, { file: ent.file, cloexec: ent.cloexec }); }
    c.sigactions = parent.sigactions.map(a => ({ ...a }));
    c.sigmask = parent.sigmask;
    c.argv = parent.argv; c.envp = parent.envp; c.comm = parent.comm;
    c.exe = parent.exe; c.exePath = parent.exePath; c.ctty = parent.ctty;
    c.nice = parent.nice; c.personality = parent.personality;
    c.rlimits = new Map(parent.rlimits);
    c.secure = parent.secure;
    // new instance of the same module, with a copy of the parent's memory
    const module = parent.module;
    const inst = this.makeInstance(c, module);
    c.module = module;
    c.instance = inst; c.exports = inst.exports; c.memory = inst.exports.memory;
    const need = parent.memory.buffer.byteLength - c.memory.buffer.byteLength;
    if (need > 0) c.memory.grow(need / 65536);
    new Uint8Array(c.memory.buffer).set(new Uint8Array(parent.memory.buffer));
    c.exports.__stack_pointer.value = parent.exports.__stack_pointer.value;
    c.mm = parent.mm.clone(c.memory);
    c.asyncBuf = parent.asyncBuf; c.scratch = parent.scratch;
    c.sj = new Map(parent.sj);
    c.started = true;
    c.resume = { kind: 'value', value: 0 };
    parent.resume = { kind: 'value', value: c.pid };
    this.procs.set(c.pid, c);
    c.state = 'R';
    this.enqueue(c);
    this.onFork?.(parent, c);
  }

  finishSetjmp(p) {
    const env = p.sjEnv;
    const old = p.dv.getUint32(env, true);
    const prev = p.sj.get(old);
    if (prev && prev.env === env) p.sj.delete(old);
    const id = ++this.sjCounter;
    p.dv.setUint32(env, id, true);
    const cur = p.dv.getUint32(p.asyncBuf, true);
    p.sj.set(id, {
      env,
      data: p.u8.slice(p.asyncBuf + 8, cur),
      sp: p.exports.__stack_pointer.value,
    });
    p.resume = { kind: 'value', value: 0 };
  }

  restoreLongjmp(p, lj) {
    const s = p.sj.get(lj.id);
    if (!s) return false;
    const b = p.asyncBuf;
    p.u8.set(s.data, b + 8);
    p.dv.setUint32(b, b + 8 + s.data.length, true);
    p.dv.setUint32(b + 4, b + ASYNC_SIZE, true);
    p.exports.__stack_pointer.value = s.sp;
    p.resume = { kind: 'value', value: lj.val };
    p.handlerDepth = 0;
    return true;
  }

  closeFd(p, fd) {
    const ent = p.fds.get(fd);
    if (!ent) fail(E.EBADF);
    p.fds.delete(fd);
    this.releaseFile(ent.file);
  }

  releaseFile(file) {
    if (--file.refs > 0) return;
    file.ops?.close?.(this, file);
  }

  doExit(p, info) {
    if (p.state === 'Z') { if (p === this.current) throw new ProcExit(); return; }
    p.exitInfo = info;
    for (const fd of [...p.fds.keys()]) { try { this.closeFd(p, fd); } catch {} }
    for (const q of p.waitQueues) q.remove(p);
    p.waitQueues = [];
    if (p.waitTimer) { clearTimeout(p.waitTimer); p.waitTimer = null; }
    if (p.itimer) { clearTimeout(p.itimer.handle); p.itimer = null; }
    // session leader: hang up the controlling terminal
    if (p.sid === p.pid && p.ctty && p.ctty.session === p.sid) {
      const tty = p.ctty;
      const fg = tty.pgrp;
      tty.session = 0; tty.pgrp = 0;
      if (fg) { this.signalPgrp(fg, SIG.HUP); this.signalPgrp(fg, SIG.CONT); }
      for (const q of this.procs.values()) if (q.sid === p.sid) q.ctty = null;
    }
    // reparent children to init
    const init = this.procs.get(1);
    let zombieToInit = false;
    for (const c of this.procs.values()) {
      if (c.ppid === p.pid && c !== p) {
        c.ppid = 1;
        if (c.state === 'Z') zombieToInit = true;
      }
    }
    p.state = 'Z';
    p.stopped = false;
    p.queued = false;
    const parent = this.procs.get(p.ppid);
    p.instance = null; p.exports = null; p.memory = null; p._buf = null; p._u8 = null; p._dv = null;
    p.mm = null; p.sj = null;
    if (p.pid === 1) {
      const sig = info.signal;
      this.panic(`Attempted to kill init! exitcode=0x${(sig ? sig : (info.code & 0xff) << 8).toString(16).padStart(8, '0')}`);
    } else if (parent) {
      const pact = parent.sigactions[SIG.CHLD];
      if (pact.handler === SIG_IGN || (pact.flags & SA.NOCLDWAIT)) {
        this.procs.delete(p.pid);
        parent.childQ.wakeAll(this);
      } else {
        const code = info.signal ? (info.core ? CLD.DUMPED : CLD.KILLED) : CLD.EXITED;
        this.notifyParent(p, code, info.signal ? info.signal : info.code);
      }
    }
    if (zombieToInit && init) init.childQ.wakeAll(this);
    this.onExit?.(p);
    if (p === this.current) throw new ProcExit();
  }

  panic(msg) {
    this.consoleWrite?.(`[${(this.uptimeMs() / 1000).toFixed(6).padStart(12)}] Kernel panic - not syncing: ${msg}\r\n`);
    this.halted = true;
    this.onHalt('panic');
  }
}
