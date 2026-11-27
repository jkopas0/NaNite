// Process, signal, time, memory and system-information system calls.
import { E, SIG, NSIG, SA, CLD, W, MAP, CLONE, PAGE } from './constants.js';
import { fail } from './vfs.js';
import { UNWOUND, LongJump, ASYNC_SIZE } from './kernel.js';
import { enc, hide } from './sched.js';

const bit = (s) => 1n << BigInt(s - 1);
const UNBLOCKABLE = bit(SIG.KILL) | bit(SIG.STOP);
const AT_NULL = 0, AT_PHDR = 3, AT_PHNUM = 5, AT_PAGESZ = 6, AT_BASE = 7, AT_FLAGS = 8, AT_ENTRY = 9,
  AT_UID = 11, AT_EUID = 12, AT_GID = 13, AT_EGID = 14, AT_PLATFORM = 15, AT_HWCAP = 16, AT_CLKTCK = 17,
  AT_SECURE = 23, AT_RANDOM = 25, AT_EXECFN = 31;

export function installProc(K) {
  const P = K.prototype;

  // ---- startup block (argc/argv/envp/auxv) -------------------------------------
  P.startupLayout = function (p) {
    const strs = [...p.argv, ...p.envp].map(s => enc.encode(s + '\0'));
    const execfn = enc.encode((p.argv[0] ?? '') + '\0');
    const platform = enc.encode('i686\0');
    const aux = 16;
    const header = 4 + (p.argv.length + 1) * 4 + (p.envp.length + 1) * 4 + aux * 8;
    const strBytes = strs.reduce((s, b) => s + b.length, 0) + execfn.length + platform.length + 16;
    return { strs, execfn, platform, header, size: (header + strBytes + 15) & ~15 };
  };
  P.sys_wasm_startup_size = function (p) { return this.startupLayout(p).size; };
  P.sys_wasm_startup_fill = function (p, addr) {
    addr >>>= 0;
    const L = this.startupLayout(p);
    p.check(addr, L.size);
    let s = addr + L.header;
    const ptrs = [];
    for (const b of L.strs) { p.writeBytes(s, b); ptrs.push(s); s += b.length; }
    const execfn = s; p.writeBytes(s, L.execfn); s += L.execfn.length;
    const plat = s; p.writeBytes(s, L.platform); s += L.platform.length;
    const rnd = s; p.writeBytes(s, crypto.getRandomValues(new Uint8Array(16)));
    let o = addr;
    p.w32(o, p.argv.length); o += 4;
    for (let i = 0; i < p.argv.length; i++) { p.w32(o, ptrs[i]); o += 4; }
    p.w32(o, 0); o += 4;
    for (let i = 0; i < p.envp.length; i++) { p.w32(o, ptrs[p.argv.length + i]); o += 4; }
    p.w32(o, 0); o += 4;
    const aux = [[AT_HWCAP, 0], [AT_PAGESZ, PAGE], [AT_CLKTCK, 100], [AT_PHDR, 0], [AT_PHNUM, 0],
      [AT_BASE, 0], [AT_FLAGS, 0], [AT_ENTRY, 0], [AT_UID, p.uid], [AT_EUID, p.euid], [AT_GID, p.gid],
      [AT_EGID, p.egid], [AT_SECURE, p.secure ? 1 : 0], [AT_RANDOM, rnd], [AT_EXECFN, execfn],
      [AT_PLATFORM, plat]];
    for (const [k, v] of aux) { p.w32(o, k); p.w32(o + 4, v); o += 8; }
    return 0;
  };

  // ---- setjmp / longjmp ----------------------------------------------------------
  P.sys_wasm_setjmp = function (p, env) {
    if (p.handlerDepth > 0) {
      // Cannot unwind through a signal handler frame; give the jmp_buf an
      // id with no snapshot (longjmp to it will fault).
      p.w32(env >>> 0, 0);
      return 0;
    }
    // Shell loops that make no other syscalls still pass through setjmp
    // (ash's evalbltin etc.), so it is also a signal delivery point.
    if (p.pending !== 0n && this.deliverable(p)) {
      const res = this.deliverSignals(p);
      if (res === 'stop') return this.suspendRetry(p);
    }
    p.sjEnv = env >>> 0;
    this.startUnwind(p, 'setjmp');
    return UNWOUND;
  };
  P.sys_wasm_longjmp = function (p, env, val) {
    throw new LongJump(p.u32(env >>> 0), val || 1);
  };

  // ---- process creation / exec / exit ------------------------------------------------
  P.sys_clone = function (p, flags, stack, ptid, tls, ctid) {
    if (flags & CLONE.THREAD) fail(E.EINVAL);
    if (stack) fail(E.EINVAL);
    if (p.handlerDepth > 0) fail(E.EAGAIN);
    let nprocs = 0;
    for (const q of this.procs.values()) if (q.uid === p.uid) nprocs++;
    if (p.uid !== 0 && nprocs >= p.rlimit(6)[0]) fail(E.EAGAIN);
    this.startUnwind(p, 'fork');
    return UNWOUND;
  };
  P.sys_clone3 = function () { return -E.ENOSYS; };
  P.sys_execve = function (p, pathPtr, argvPtr, envpPtr) {
    const path = p.str(pathPtr);
    const argv = p.strArray(argvPtr >>> 0);
    const envp = p.strArray(envpPtr >>> 0);
    const total = [...argv, ...envp].reduce((s, x) => s + x.length + 1, 0);
    if (total > 131072 * 16) fail(E.E2BIG);
    this.exec(p, path, argv, envp);
    return 0;
  };
  P.sys_execveat = function (p, dirfd, pathPtr, argvPtr, envpPtr, flags) {
    const path = p.str(pathPtr);
    if (!path.startsWith('/') && dirfd !== -100) fail(E.ENOSYS);
    return this.sys_execve(p, pathPtr, argvPtr, envpPtr);
  };
  P.sys_exit = function (p, code) { this.doExit(p, { code: code & 0xff }); return 0; };
  P.sys_exit_group = function (p, code) { this.doExit(p, { code: code & 0xff }); return 0; };

  P.sys_waitid = function (p, idtype, id, infop, options, rusage) {
    infop >>>= 0;
    if (!(options & (W.EXITED | W.UNTRACED | W.CONTINUED))) fail(E.EINVAL);
    const match = (c) => {
      if (c.ppid !== p.pid) return false;
      if (idtype === 0) return true;
      if (idtype === 1) return c.pid === id;
      if (idtype === 2) return c.pgid === (id === 0 ? p.pgid : id);
      return false;
    };
    let any = false;
    for (const c of this.procs.values()) {
      if (!match(c)) continue;
      any = true;
      let code = 0, status = 0, reap = false;
      if (c.state === 'Z' && (options & W.EXITED)) {
        const i = c.exitInfo;
        if (i.signal) { code = i.core ? CLD.DUMPED : CLD.KILLED; status = i.signal; }
        else { code = CLD.EXITED; status = i.code; }
        reap = !(options & W.NOWAIT);
      } else if (c.stopped && !c.stopReported && (options & W.UNTRACED)) {
        code = CLD.STOPPED; status = c.stopSig;
        if (!(options & W.NOWAIT)) c.stopReported = true;
      } else if (!c.contReported && (options & W.CONTINUED)) {
        code = CLD.CONTINUED; status = SIG.CONT;
        if (!(options & W.NOWAIT)) c.contReported = true;
      } else continue;
      if (infop) {
        p.zero(infop, 128);
        p.wi32(infop, SIG.CHLD); p.wi32(infop + 8, code);
        p.wi32(infop + 12, c.pid); p.wi32(infop + 16, c.uid); p.wi32(infop + 20, status);
      }
      if (rusage) p.zero(rusage >>> 0, 72);
      if (reap) {
        p.childCpuMs += c.cpuMs + c.childCpuMs;
        this.procs.delete(c.pid);
        // clear any pending SIGCHLD if no other zombies remain? (Linux leaves it)
      }
      return 0;
    }
    if (!any) fail(E.ECHILD);
    if (options & W.NOHANG) {
      if (infop) p.zero(infop, 128);
      return 0;
    }
    return this.block([p.childQ]);
  };

  // ---- identity ----------------------------------------------------------------------
  P.sys_getpid = function (p) { return p.pid; };
  P.sys_gettid = function (p) { return p.pid; };
  P.sys_getppid = function (p) { return p.ppid; };
  P.sys_getuid = function (p) { return p.uid; };
  P.sys_geteuid = function (p) { return p.euid; };
  P.sys_getgid = function (p) { return p.gid; };
  P.sys_getegid = function (p) { return p.egid; };
  P.sys_set_tid_address = function (p) { return p.pid; };
  P.sys_set_robust_list = function () { return 0; };
  P.sys_get_robust_list = function () { return -E.ENOSYS; };

  const NOCHG = 0xffffffff;
  P.sys_setuid = function (p, uid) {
    uid >>>= 0;
    if (p.euid === 0) { p.uid = p.euid = p.suid = p.fsuid = uid; }
    else if (uid === p.uid || uid === p.suid) { p.euid = p.fsuid = uid; }
    else fail(E.EPERM);
    return 0;
  };
  P.sys_setgid = function (p, gid) {
    gid >>>= 0;
    if (p.euid === 0) { p.gid = p.egid = p.sgid = p.fsgid = gid; }
    else if (gid === p.gid || gid === p.sgid) { p.egid = p.fsgid = gid; }
    else fail(E.EPERM);
    return 0;
  };
  P.sys_setresuid = function (p, r, e, s) {
    [r, e, s] = [r >>> 0, e >>> 0, s >>> 0];
    const ok = (v) => v === NOCHG || p.euid === 0 || v === p.uid || v === p.euid || v === p.suid;
    if (!ok(r) || !ok(e) || !ok(s)) fail(E.EPERM);
    if (r !== NOCHG) p.uid = r;
    if (e !== NOCHG) p.euid = e;
    if (s !== NOCHG) p.suid = s;
    p.fsuid = p.euid;
    return 0;
  };
  P.sys_setresgid = function (p, r, e, s) {
    [r, e, s] = [r >>> 0, e >>> 0, s >>> 0];
    const ok = (v) => v === NOCHG || p.euid === 0 || v === p.gid || v === p.egid || v === p.sgid;
    if (!ok(r) || !ok(e) || !ok(s)) fail(E.EPERM);
    if (r !== NOCHG) p.gid = r;
    if (e !== NOCHG) p.egid = e;
    if (s !== NOCHG) p.sgid = s;
    p.fsgid = p.egid;
    return 0;
  };
  P.sys_setreuid = function (p, r, e) {
    [r, e] = [r >>> 0, e >>> 0];
    const oldR = p.uid;
    if (r !== NOCHG && p.euid !== 0 && r !== p.uid && r !== p.euid) fail(E.EPERM);
    if (e !== NOCHG && p.euid !== 0 && e !== p.uid && e !== p.euid && e !== p.suid) fail(E.EPERM);
    if (r !== NOCHG) p.uid = r;
    if (e !== NOCHG) p.euid = e;
    if (r !== NOCHG || (e !== NOCHG && e !== oldR)) p.suid = p.euid;
    p.fsuid = p.euid;
    return 0;
  };
  P.sys_setregid = function (p, r, e) {
    [r, e] = [r >>> 0, e >>> 0];
    const oldR = p.gid;
    if (r !== NOCHG && p.euid !== 0 && r !== p.gid && r !== p.egid) fail(E.EPERM);
    if (e !== NOCHG && p.euid !== 0 && e !== p.gid && e !== p.egid && e !== p.sgid) fail(E.EPERM);
    if (r !== NOCHG) p.gid = r;
    if (e !== NOCHG) p.egid = e;
    if (r !== NOCHG || (e !== NOCHG && e !== oldR)) p.sgid = p.egid;
    p.fsgid = p.egid;
    return 0;
  };
  P.sys_getresuid = function (p, a, b, c) { p.w32(a >>> 0, p.uid); p.w32(b >>> 0, p.euid); p.w32(c >>> 0, p.suid); return 0; };
  P.sys_getresgid = function (p, a, b, c) { p.w32(a >>> 0, p.gid); p.w32(b >>> 0, p.egid); p.w32(c >>> 0, p.sgid); return 0; };
  P.sys_setfsuid = function (p, u) { const o = p.fsuid; if (p.euid === 0 || u === p.uid || u === p.euid || u === p.suid) p.fsuid = u >>> 0; return o; };
  P.sys_setfsgid = function (p, g) { const o = p.fsgid; if (p.euid === 0 || g === p.gid || g === p.egid || g === p.sgid) p.fsgid = g >>> 0; return o; };
  P.sys_getgroups = function (p, size, list) {
    if (size === 0) return p.groups.length;
    if (size < p.groups.length) fail(E.EINVAL);
    p.groups.forEach((g, i) => p.w32((list >>> 0) + i * 4, g));
    return p.groups.length;
  };
  P.sys_setgroups = function (p, size, list) {
    if (p.euid !== 0) fail(E.EPERM);
    if (size > 65536) fail(E.EINVAL);
    const g = [];
    for (let i = 0; i < size; i++) g.push(p.u32((list >>> 0) + i * 4));
    p.groups = g;
    return 0;
  };
  P.sys_capget = function (p, hdr, data) {
    if (data) {
      const full = p.euid === 0 ? 0xffffffff : 0;
      for (let i = 0; i < 2; i++) { p.w32((data >>> 0) + i * 12, full); p.w32((data >>> 0) + i * 12 + 4, full); p.w32((data >>> 0) + i * 12 + 8, 0); }
    }
    return 0;
  };
  P.sys_capset = function (p) { return p.euid === 0 ? 0 : -E.EPERM; };

  // ---- process groups & sessions --------------------------------------------------------
  P.sys_setpgid = function (p, pid, pgid) {
    if (pgid < 0) fail(E.EINVAL);
    const t = pid === 0 ? p : this.procs.get(pid);
    if (!t || t.state === 'Z') fail(E.ESRCH);
    if (t !== p && t.ppid !== p.pid) fail(E.ESRCH);
    if (t !== p && t.execed && t.ppid === p.pid && t.sidAtFork !== undefined) { /* allow */ }
    if (t.sid === t.pid) fail(E.EPERM);
    if (t.sid !== p.sid) fail(E.EPERM);
    const target = pgid === 0 ? t.pid : pgid;
    if (target !== t.pid && ![...this.procs.values()].some(q => q.pgid === target && q.sid === p.sid && q.state !== 'Z')) fail(E.EPERM);
    t.pgid = target;
    return 0;
  };
  P.sys_getpgid = function (p, pid) {
    const t = pid === 0 ? p : this.procs.get(pid);
    if (!t) fail(E.ESRCH);
    return t.pgid;
  };
  P.sys_getsid = function (p, pid) {
    const t = pid === 0 ? p : this.procs.get(pid);
    if (!t) fail(E.ESRCH);
    return t.sid;
  };
  P.sys_setsid = function (p) {
    // EPERM if a process group with id == caller's pid already exists
    for (const q of this.procs.values()) if (q.pgid === p.pid && q.state !== 'Z') fail(E.EPERM);
    p.sid = p.pid; p.pgid = p.pid; p.ctty = null;
    return p.sid;
  };

  // ---- signals ----------------------------------------------------------------------------
  P.sys_kill = function (p, pid, sig) {
    if (sig < 0 || sig >= NSIG) fail(E.EINVAL);
    const canSignal = (t) => p.euid === 0 || p.uid === t.uid || p.uid === t.suid || p.euid === t.uid || p.euid === t.suid
      || (sig === SIG.CONT && t.sid === p.sid);
    const info = { code: 0, pid: p.pid, uid: p.uid };
    let targets;
    if (pid > 0) {
      const t = this.procs.get(pid);
      if (!t || t.state === 'Z') { if (t && t.state === 'Z') return 0; fail(E.ESRCH); }
      targets = [t];
    } else if (pid === 0) targets = [...this.procs.values()].filter(t => t.pgid === p.pgid);
    else if (pid === -1) targets = [...this.procs.values()].filter(t => t.pid !== 1 && t !== p);
    else targets = [...this.procs.values()].filter(t => t.pgid === -pid);
    targets = targets.filter(t => t.state !== 'Z');
    if (!targets.length) fail(E.ESRCH);
    let sent = 0;
    for (const t of targets) {
      if (!canSignal(t)) continue;
      if (t.pid === 1 && (sig === SIG.KILL || sig === SIG.STOP)) { sent++; continue; }
      // init (SIGNAL_UNKILLABLE) ignores signals it has no handler for,
      // unless they are blocked (busybox init collects them with sigtimedwait)
      if (t.pid === 1 && sig !== 0 && t.sigactions[sig].handler === 0 && !(t.sigmask & bit(sig))) { sent++; continue; }
      sent++;
      if (sig) this.sendSignal(t, sig, info);
    }
    if (!sent) fail(E.EPERM);
    return 0;
  };
  P.sys_tkill = function (p, tid, sig) { return this.sys_kill(p, tid, sig); };
  P.sys_tgkill = function (p, tgid, tid, sig) { return this.sys_kill(p, tid, sig); };
  P.sys_rt_sigqueueinfo = function (p, pid, sig) { return this.sys_kill(p, pid, sig); };

  P.sys_rt_sigaction = function (p, sig, act, oact, size) {
    if (sig < 1 || sig >= NSIG) fail(E.EINVAL);
    act >>>= 0; oact >>>= 0;
    const cur = p.sigactions[sig];
    if (oact) {
      p.w32(oact, cur.handler); p.w32(oact + 4, cur.flags);
      p.wbig64(oact + 8, cur.mask); p.w32(oact + 16, 0);
    }
    if (act) {
      if (sig === SIG.KILL || sig === SIG.STOP) fail(E.EINVAL);
      const handler = p.u32(act), flags = p.u32(act + 4), mask = p.big64(act + 8);
      p.sigactions[sig] = { handler, flags, mask: mask & ~UNBLOCKABLE };
      // setting SIG_IGN discards pending; so does SIG_DFL with ignore default
      if (handler === 1 || (handler === 0 && [SIG.CHLD, SIG.URG, SIG.WINCH].includes(sig))) p.pending &= ~bit(sig);
    }
    return 0;
  };
  P.sys_rt_sigprocmask = function (p, how, set, oset, size) {
    set >>>= 0; oset >>>= 0;
    const old = p.sigmask;
    if (set) {
      const m = p.big64(set);
      if (how === 0) p.sigmask |= m;
      else if (how === 1) p.sigmask &= ~m;
      else if (how === 2) p.sigmask = m;
      else fail(E.EINVAL);
      p.sigmask &= ~UNBLOCKABLE;
    }
    if (oset) p.wbig64(oset, old);
    return 0;
  };
  P.sys_rt_sigpending = function (p, set) { p.wbig64(set >>> 0, p.pending & p.sigmask); return 0; };
  P.sys_rt_sigsuspend = function (p, maskPtr) {
    if (!p.sysState) p.sysState = { saved: p.sigmask };
    p.sigmask = p.big64(maskPtr >>> 0) & ~UNBLOCKABLE;
    if (this.deliverable(p)) {
      const res = this.deliverSignals(p);
      if (res === 'stop') return this.block([], -1, true);
      if (res === 'none') return this.block([], -1, true);
      p.sigmask = p.sysState.saved;
      return -E.EINTR;
    }
    return this.block([], -1, true);
  };
  P.sys_rt_sigtimedwait_time64 = function (p, setPtr, infoPtr, ts) {
    const set = p.big64(setPtr >>> 0);
    if (!p.sysState) {
      const t = this.readTimeout(p, ts >>> 0);
      p.sysState = { deadline: t < 0 ? null : this.uptimeMs() + t };
    }
    const ready = p.pending & set;
    if (ready) {
      let sig = 1;
      while (!(ready & bit(sig))) sig++;
      p.pending &= ~bit(sig);
      p.sigwaitSet = 0n;
      if (infoPtr) {
        p.zero(infoPtr >>> 0, 128); p.wi32(infoPtr >>> 0, sig);
        const i = p.siginfo?.[sig];
        if (i) { p.wi32((infoPtr >>> 0) + 8, i.code || 0); p.wi32((infoPtr >>> 0) + 12, i.pid || 0); p.wi32((infoPtr >>> 0) + 16, i.uid || 0); p.wi32((infoPtr >>> 0) + 20, i.status || 0); }
      }
      return sig;
    }
    const left = p.sysState.deadline === null ? -1 : p.sysState.deadline - this.uptimeMs();
    if (p.sysState.deadline !== null && left <= 0) { p.sigwaitSet = 0n; fail(E.EAGAIN); }
    p.sigwaitSet = set;    // sendSignal wakes us when one of these arrives
    return this.block([], left, true);
  };
  P.sys_sigaltstack = function (p, ss, oss) {
    if (oss) { p.zero(oss >>> 0, 12); p.wi32((oss >>> 0) + 4, 2); }  // SS_DISABLE
    return 0;
  };
  P.sys_rt_sigreturn = function () { return -E.ENOSYS; };

  // ---- time ---------------------------------------------------------------------------------
  P.writeTs = function (p, a, ms) {
    const sec = Math.floor(ms / 1000);
    const nsec = Math.floor((ms - sec * 1000) * 1e6);
    p.w64(a, sec); p.w64(a + 8, nsec);
  };
  P.clockMs = function (p, clk) {
    switch (clk) {
      case 0: case 5: case 8: case 11: return this.realtimeMs() + (typeof performance !== 'undefined' ? (performance.now() % 1) : 0);
      case 1: case 4: case 6: case 7: case 9: return this.uptimeMs();
      case 2: return p.cpuMs + (this.current === p ? this.uptimeMs() - this.sliceStart : 0);
      case 3: return p.cpuMs + (this.current === p ? this.uptimeMs() - this.sliceStart : 0);
    }
    fail(E.EINVAL);
  };
  P.sys_clock_gettime64 = function (p, clk, ts) { this.writeTs(p, ts >>> 0, this.clockMs(p, clk)); return 0; };
  P.sys_clock_getres_time64 = function (p, clk, ts) {
    this.clockMs(p, clk);
    if (ts) { p.w64(ts >>> 0, 0); p.w64((ts >>> 0) + 8, 1); }
    return 0;
  };
  P.sys_clock_settime64 = function (p, clk, ts) {
    if (clk !== 0) fail(E.EINVAL);
    if (p.euid !== 0) fail(E.EPERM);
    const ms = p.i64(ts >>> 0) * 1000 + p.u32((ts >>> 0) + 8) / 1e6;
    this.clockOffsetMs = ms - Date.now();
    return 0;
  };
  P.sys_settimeofday = function (p, tv, tz) {
    if (p.euid !== 0) fail(E.EPERM);
    if (tz) this.timezone = { minuteswest: p.i32(tz >>> 0), dsttime: p.i32((tz >>> 0) + 4) };
    return 0;
  };
  P.sys_clock_adjtime64 = function (p, clk, tx) {
    if (tx) p.zero(tx >>> 0, 4);
    return 0;  // TIME_OK
  };
  P.sys_clock_nanosleep_time64 = function (p, clk, flags, req, rem) {
    if (!p.sysState) {
      const ms = p.i64(req >>> 0) * 1000 + p.u32((req >>> 0) + 8) / 1e6;
      const now = this.clockMs(p, clk);
      const target = (flags & 1) ? ms - now : ms;      // TIMER_ABSTIME
      p.sysState = { deadline: this.uptimeMs() + Math.max(0, target), rem: rem >>> 0 };
    }
    const left = p.sysState.deadline - this.uptimeMs();
    if (left <= 0) return 0;
    const blk = this.block([], left, true);
    blk.onInterrupt = () => { if (p.sysState?.rem) this.writeTs(p, p.sysState.rem, left); };
    return blk;
  };
  P.sys_getitimer = function (p, which, val) {
    p.zero(val >>> 0, 16);
    if (which === 0 && p.itimer) {
      const left = Math.max(0, p.itimer.deadline - this.uptimeMs());
      const iv = p.itimer.interval;
      p.w32(val >>> 0, Math.floor(iv / 1000)); p.w32((val >>> 0) + 4, Math.floor((iv % 1000) * 1000));
      p.w32((val >>> 0) + 8, Math.floor(left / 1000)); p.w32((val >>> 0) + 12, Math.floor((left % 1000) * 1000));
    }
    return 0;
  };
  P.sys_setitimer = function (p, which, val, old) {
    if (old) this.sys_getitimer(p, which, old);
    if (which !== 0) return 0;
    const iv = p.i32(val >>> 0) * 1000 + p.i32((val >>> 0) + 4) / 1000;
    const v = p.i32((val >>> 0) + 8) * 1000 + p.i32((val >>> 0) + 12) / 1000;
    if (p.itimer) { clearTimeout(p.itimer.handle); p.itimer = null; }
    if (v > 0) this.armItimer(p, v, iv);
    return 0;
  };
  P.armItimer = function (p, ms, iv) {
    p.itimer = { deadline: this.uptimeMs() + ms, interval: iv };
    hide(p.itimer, 'handle', this.setTimeout(() => {
      if (p.state === 'Z') return;
      this.sendSignal(p, SIG.ALRM);
      if (iv > 0) this.armItimer(p, iv, iv); else p.itimer = null;
      this.schedule();
    }, Math.max(0, ms)));
  };
  P.sys_times = function (p, buf) {
    if (buf) {
      const t = (ms) => Math.floor(ms / 10);
      p.w32(buf >>> 0, t(p.cpuMs)); p.w32((buf >>> 0) + 4, 0);
      p.w32((buf >>> 0) + 8, t(p.childCpuMs)); p.w32((buf >>> 0) + 12, 0);
    }
    return Math.floor(this.uptimeMs() / 10) | 0;
  };
  P.sys_getrusage = function (p, who, ru) {
    p.zero(ru >>> 0, 72);
    const ms = who === -1 ? p.childCpuMs : p.cpuMs;
    p.w32(ru >>> 0, Math.floor(ms / 1000)); p.w32((ru >>> 0) + 4, Math.floor((ms % 1000) * 1000));
    return 0;
  };

  // ---- scheduling ------------------------------------------------------------------------
  P.sys_sched_yield = function (p) {
    if (this.runq.length) { p.resume = { kind: 'value', value: 0 }; this.startUnwind(p, 'yield'); return UNWOUND; }
    return 0;
  };
  P.sys_sched_getaffinity = function (p, pid, size, mask) {
    if (size < 4) fail(E.EINVAL);
    p.zero(mask >>> 0, size);
    p.w8(mask >>> 0, 1);
    return 4;
  };
  P.sys_sched_setaffinity = function () { return 0; };
  P.sys_sched_getscheduler = function () { return 0; };
  P.sys_sched_setscheduler = function (p) { return p.euid === 0 ? 0 : -E.EPERM; };
  P.sys_sched_getparam = function (p, pid, param) { p.w32(param >>> 0, 0); return 0; };
  P.sys_sched_setparam = function () { return 0; };
  P.sys_sched_get_priority_max = function (p, pol) { return pol === 1 || pol === 2 ? 99 : 0; };
  P.sys_sched_get_priority_min = function (p, pol) { return pol === 1 || pol === 2 ? 1 : 0; };
  P.sys_sched_rr_get_interval_time64 = function (p, pid, ts) { this.writeTs(p, ts >>> 0, 100); return 0; };
  P.sys_getpriority = function (p, which, who) {
    const t = who === 0 ? p : this.procs.get(who);
    if (!t) fail(E.ESRCH);
    return 20 - t.nice;
  };
  P.sys_setpriority = function (p, which, who, prio) {
    const ts = which === 0 ? [who === 0 ? p : this.procs.get(who)].filter(Boolean)
      : [...this.procs.values()].filter(q => which === 1 ? q.pgid === (who || p.pgid) : q.uid === (who || p.uid));
    if (!ts.length) fail(E.ESRCH);
    prio = Math.max(-20, Math.min(19, prio));
    for (const t of ts) {
      if (p.euid !== 0 && (prio < t.nice || t.uid !== p.euid)) fail(prio < t.nice ? E.EACCES : E.EPERM);
      t.nice = prio;
    }
    return 0;
  };
  P.sys_getcpu = function (p, cpu, node) { if (cpu) p.w32(cpu >>> 0, 0); if (node) p.w32(node >>> 0, 0); return 0; };
  P.sys_prlimit64 = function (p, pid, res, nw, old) {
    const t = pid === 0 ? p : this.procs.get(pid);
    if (!t) fail(E.ESRCH);
    if (res < 0 || res >= 16) fail(E.EINVAL);
    const cur = t.rlimit(res);
    const toBig = (v) => (v === 0xffffffff ? 0xffffffffffffffffn : BigInt(v));
    if (old) { p.wbig64(old >>> 0, toBig(cur[0])); p.wbig64((old >>> 0) + 8, toBig(cur[1])); }
    if (nw) {
      const cvt = (b) => (b >= 0xffffffffn ? 0xffffffff : Number(b));
      const soft = cvt(p.big64(nw >>> 0)), hard = cvt(p.big64((nw >>> 0) + 8));
      if (soft > hard) fail(E.EINVAL);
      if (hard > cur[1] && p.euid !== 0) fail(E.EPERM);
      t.rlimits.set(res, [soft, hard]);
    }
    return 0;
  };
  P.sys_personality = function (p, pers) {
    const old = p.personality;
    if ((pers >>> 0) !== 0xffffffff) p.personality = pers >>> 0;
    return old;
  };
  P.sys_prctl = function (p, opt, a2) {
    switch (opt) {
      case 15: p.comm = p.str(a2 >>> 0, 0).slice(0, 15); return 0;   // PR_SET_NAME
      case 16: p.writeStr(a2 >>> 0, p.comm, 16); return 0;           // PR_GET_NAME
      case 1: case 2: case 4: case 3: case 8: case 36: case 37: case 38: case 39: return 0;
    }
    return -E.EINVAL;
  };
  P.sys_membarrier = function () { return 0; };
  P.sys_futex_time64 = function (p, uaddr, op) {
    const cmd = op & 0x7f;
    if (cmd === 0 || cmd === 9) return -E.EAGAIN;   // FUTEX_WAIT: never sleep (no threads)
    return 0;
  };
  P.sys_unshare = function () { return -E.EPERM; };
  P.sys_setns = function () { return -E.EPERM; };

  // ---- memory -------------------------------------------------------------------------------
  P.sys_brk = function (p, addr) { return p.mm.base; };
  P.sys_mmap2 = function (p, addr, len, prot, flags, fd, pgoff) {
    addr >>>= 0; len >>>= 0;
    if (len === 0) fail(E.EINVAL);
    const size = Math.ceil(len / PAGE) * PAGE;
    let a = 0;
    if (flags & MAP.FIXED) {
      if (addr % PAGE) fail(E.EINVAL);
      if (addr < p.mm.base || addr + size > p.mm.end) fail(E.ENOMEM);
      p.mm.take(addr, size);
      new Uint8Array(p.memory.buffer, addr, size).fill(0);
      a = addr;
    } else {
      a = p.mm.alloc(size);
      if (!a) fail(E.ENOMEM);
    }
    if (!(flags & MAP.ANON)) {
      const f = p.getFile(fd);
      if (!f.readable) { p.mm.release(a, size); fail(E.EACCES); }
      const off = pgoff * PAGE;
      let data;
      if (f.inode && f.inode.data && !f.inode.gen) data = f.inode.readAt(off, len);
      else if (f.bdev) data = f.bdev.read(off, len);
      else if (f.ops.read && f.ops.noPos) data = new Uint8Array(0);
      else { p.mm.release(a, size); fail(E.ENODEV); }
      p.u8.set(data, a);
    }
    return a | 0;
  };
  P.sys_munmap = function (p, addr, len) {
    addr >>>= 0; len >>>= 0;
    if (addr % PAGE) fail(E.EINVAL);
    if (addr === p.asyncBuf || addr === p.scratch) return 0;
    p.mm.release(addr, len);
    return 0;
  };
  P.sys_mremap = function (p, old, oldLen, newLen, flags, newAddr) {
    old >>>= 0; oldLen = Math.ceil((oldLen >>> 0) / PAGE) * PAGE; newLen = Math.ceil((newLen >>> 0) / PAGE) * PAGE;
    if (old % PAGE || newLen === 0) fail(E.EINVAL);
    if (newLen <= oldLen) { if (newLen < oldLen) p.mm.release(old + newLen, oldLen - newLen); return old | 0; }
    if (p.mm.isFree(old + oldLen, newLen - oldLen) && p.mm.take(old + oldLen, newLen - oldLen)) {
      new Uint8Array(p.memory.buffer, old + oldLen, newLen - oldLen).fill(0);
      return old | 0;
    }
    if (!(flags & 1)) fail(E.ENOMEM);   // MREMAP_MAYMOVE
    const a = p.mm.alloc(newLen);
    if (!a) fail(E.ENOMEM);
    p.u8.copyWithin(a, old, old + oldLen);
    p.mm.release(old, oldLen);
    return a | 0;
  };
  P.sys_mprotect = function () { return 0; };
  P.sys_madvise = function () { return 0; };
  P.sys_msync = function () { return 0; };
  P.sys_mlock = function () { return 0; };
  P.sys_munlock = function () { return 0; };
  P.sys_mlockall = function () { return 0; };
  P.sys_munlockall = function () { return 0; };
  P.sys_mincore = function (p, addr, len, vec) { p.u8.fill(1, vec >>> 0, (vec >>> 0) + Math.ceil((len >>> 0) / PAGE)); return 0; };
  P.sys_memfd_create = function () { return -E.ENOSYS; };

  // ---- system information ----------------------------------------------------------------------
  P.sys_uname = function (p, buf) {
    buf >>>= 0;
    const f = [this.uts.sysname, this.hostname, this.uts.release, this.uts.version,
      (p.personality & 0xff) === 8 ? 'i686' : this.uts.machine, this.domainname];
    f.forEach((s, i) => p.writeStr(buf + i * 65, s, 65));
    return 0;
  };
  P.sys_sethostname = function (p, name, len) {
    if (p.euid !== 0) fail(E.EPERM);
    if (len < 0 || len > 64) fail(E.EINVAL);
    this.hostname = new TextDecoder().decode(p.view(name >>> 0, len)).replace(/\0.*$/, '');
    return 0;
  };
  P.sys_setdomainname = function (p, name, len) {
    if (p.euid !== 0) fail(E.EPERM);
    if (len < 0 || len > 64) fail(E.EINVAL);
    this.domainname = new TextDecoder().decode(p.view(name >>> 0, len)).replace(/\0.*$/, '');
    return 0;
  };
  P.sys_sysinfo = function (p, b) {
    b >>>= 0;
    p.zero(b, 64);
    const m = this.memInfo();
    p.w32(b, Math.floor(this.uptimeMs() / 1000));
    const la = this.loadavg();
    for (let i = 0; i < 3; i++) p.w32(b + 4 + i * 4, Math.floor(la[i] * 65536));
    p.w32(b + 16, m.total); p.w32(b + 20, m.free); p.w32(b + 24, m.shmem); p.w32(b + 28, m.buffers);
    p.w32(b + 32, m.swapTotal); p.w32(b + 36, m.swapFree);
    p.w16(b + 40, [...this.procs.values()].filter(q => q.state !== 'Z').length);
    p.w32(b + 52, 1024);   // mem_unit = 1 KiB
    return 0;
  };
  P.sys_getrandom = function (p, buf, len, flags) {
    len = Math.min(len >>> 0, 33554431);
    const out = new Uint8Array(len);
    for (let i = 0; i < len; i += 65536) crypto.getRandomValues(out.subarray(i, Math.min(len, i + 65536)));
    p.writeBytes(buf >>> 0, out);
    return len;
  };
  P.sys_syslog = function (p, type, buf, len) {
    // klogctl(): 2 read, 3 read all, 4 read+clear, 5 clear, 6/7 console off/on, 8 level, 9 unread, 10 size
    switch (type) {
      case 0: case 1: return 0;
      case 3: case 4: case 2: {
        if (p.euid !== 0 && this.dmesgRestrict) fail(E.EPERM);
        const text = this.klogText();
        const b = enc.encode(text);
        const n = Math.min(b.length, len >>> 0);
        p.writeBytes(buf >>> 0, b.subarray(b.length - n));
        if (type === 4) this.klog = [];
        return n;
      }
      case 5: if (p.euid !== 0) fail(E.EPERM); this.klog = []; return 0;
      case 6: case 7: case 8: if (p.euid !== 0) fail(E.EPERM); if (type === 8) this.consoleLoglevel = len; return 0;
      case 9: return enc.encode(this.klogText()).length;
      case 10: return 131072;
    }
    fail(E.EINVAL);
  };
  P.klogText = function () {
    return this.klog.map(e => `<${e.level}>[${e.t.toFixed(6).padStart(12)}] ${e.msg}\n`).join('');
  };
  P.sys_reboot = function (p, m1, m2, cmd) {
    if (p.euid !== 0) fail(E.EPERM);
    if ((m1 >>> 0) !== 0xfee1dead) fail(E.EINVAL);
    cmd >>>= 0;
    if (cmd === 0 || cmd === 0x89abcdef) return 0;          // CAD_OFF / CAD_ON
    const what = cmd === 0x01234567 ? 'reboot' : cmd === 0x4321fedc ? 'poweroff' : 'halt';
    const msg = what === 'reboot' ? 'reboot: Restarting system' : what === 'poweroff' ? 'reboot: Power down' : 'reboot: System halted';
    this.consoleWrite?.(`[${(this.uptimeMs() / 1000).toFixed(6).padStart(12)}] ${msg}\r\n`);
    this.halted = true;
    this.onHalt(what);
    this.doExit(p, { code: 0 });
    return 0;
  };
  P.sys_acct = function (p) { return p.euid === 0 ? 0 : -E.EPERM; };
  P.sys_swapon = function (p, pathPtr, flags) {
    if (p.euid !== 0) fail(E.EPERM);
    const path = p.str(pathPtr);
    const ino = this.vfs.resolve(p, p.cwd, path, true);
    const dev = this.blockDevs.get(ino.rdev);
    if (this.swaps.some(s => s.ino === ino)) fail(E.EBUSY);
    const size = dev ? dev.size : ino.size;
    // a swap area needs the "SWAPSPACE2" signature written by mkswap
    const sig = dev ? dev.read(4086, 10) : ino.readAt(4086, 10);
    if (new TextDecoder().decode(sig) !== 'SWAPSPACE2') fail(E.EINVAL);
    this.swaps.push({ path, ino, size, type: dev ? 'partition' : 'file', prio: -2 - this.swaps.length });
    return 0;
  };
  P.sys_swapoff = function (p, pathPtr) {
    if (p.euid !== 0) fail(E.EPERM);
    const ino = this.vfs.resolve(p, p.cwd, p.str(pathPtr), true);
    const i = this.swaps.findIndex(s => s.ino === ino);
    if (i < 0) fail(E.EINVAL);
    this.swaps.splice(i, 1);
    return 0;
  };
  P.sys_init_module = function (p) { return p.euid === 0 ? -E.ENOEXEC : -E.EPERM; };
  P.sys_delete_module = function (p) { return p.euid === 0 ? -E.ENOENT : -E.EPERM; };
  P.sys_vhangup = function (p) { return p.euid === 0 ? 0 : -E.EPERM; };
  P.sys_pidfd_open = function () { return -E.ENOSYS; };
  P.sys_inotify_init1 = function () { return -E.ENOSYS; };
  P.sys_eventfd2 = function () { return -E.ENOSYS; };
  P.sys_epoll_create1 = function () { return -E.ENOSYS; };
  P.sys_msgget = function () { return -E.ENOSYS; };
  P.sys_semget = function () { return -E.ENOSYS; };
  P.sys_shmget = function () { return -E.ENOSYS; };
}
