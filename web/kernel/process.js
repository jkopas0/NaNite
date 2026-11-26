// Process state, user-memory access and the per-process mmap allocator.
import { E, NSIG, PAGE } from './constants.js';
import { fail } from './vfs.js';
import { WaitQueue, enc, dec } from './sched.js';

const WASM_PAGE = 65536;
export const MAX_MEMORY = 1024 * 1024 * 1024;  // per-process cap (bytes)

// First-fit page allocator over a process's linear memory, above the heap
// base. Backs mmap/munmap/mremap (brk always "fails", so musl's malloc
// uses mmap exclusively).
export class MM {
  constructor(memory, heapBase) {
    this.memory = memory;
    this.base = Math.ceil(heapBase / PAGE) * PAGE;
    this.free = [];                         // sorted [start, len]
    const end = memory.buffer.byteLength;
    if (end > this.base) this.free.push([this.base, end - this.base]);
    this.mapped = 0;
  }
  clone(memory) {
    const m = Object.create(MM.prototype);
    m.memory = memory; m.base = this.base; m.mapped = this.mapped;
    m.free = this.free.map(f => [f[0], f[1]]);
    return m;
  }
  get end() { return this.memory.buffer.byteLength; }
  grow(minBytes) {
    const end = this.end;
    let need = minBytes;
    const last = this.free[this.free.length - 1];
    if (last && last[0] + last[1] === end) need -= last[1];
    const pages = Math.ceil(Math.max(need, 1) / WASM_PAGE);
    if (end + pages * WASM_PAGE > MAX_MEMORY) return false;
    try { this.memory.grow(pages); } catch { return false; }
    this.release(end, pages * WASM_PAGE, false);
    return true;
  }
  alloc(len) {
    len = Math.ceil(len / PAGE) * PAGE;
    for (let attempt = 0; attempt < 2; attempt++) {
      for (let i = 0; i < this.free.length; i++) {
        const f = this.free[i];
        if (f[1] >= len) {
          const addr = f[0];
          if (f[1] === len) this.free.splice(i, 1); else { f[0] += len; f[1] -= len; }
          new Uint8Array(this.memory.buffer, addr, len).fill(0);
          this.mapped += len;
          return addr;
        }
      }
      if (!this.grow(len)) return 0;
    }
    return 0;
  }
  // Is [addr, addr+len) entirely free?
  isFree(addr, len) {
    return this.free.some(f => addr >= f[0] && addr + len <= f[0] + f[1]);
  }
  take(addr, len) {           // carve a specific free range out (MAP_FIXED / mremap)
    for (let i = 0; i < this.free.length; i++) {
      const f = this.free[i];
      if (addr >= f[0] && addr + len <= f[0] + f[1]) {
        const parts = [];
        if (addr > f[0]) parts.push([f[0], addr - f[0]]);
        if (addr + len < f[0] + f[1]) parts.push([addr + len, f[0] + f[1] - addr - len]);
        this.free.splice(i, 1, ...parts);
        this.mapped += len;
        return true;
      }
    }
    return false;
  }
  release(addr, len, count = true) {
    len = Math.ceil(len / PAGE) * PAGE;
    if (addr < this.base || len <= 0) return;
    // remove any overlap with existing free ranges, then insert and merge
    const out = [];
    let ins = [addr, len];
    for (const f of this.free) {
      const fe = f[0] + f[1], ie = ins[0] + ins[1];
      if (fe < ins[0] || f[0] > ie) out.push(f);
      else ins = [Math.min(f[0], ins[0]), Math.max(fe, ie) - Math.min(f[0], ins[0])];
    }
    out.push(ins);
    out.sort((a, b) => a[0] - b[0]);
    this.free = out;
    if (count) this.mapped = Math.max(0, this.mapped - len);
  }
}

export class Process {
  constructor(kernel, pid) {
    this.kernel = kernel;
    this.pid = pid;
    this.ppid = 0;
    this.pgid = pid;
    this.sid = pid;
    this.uid = this.euid = this.suid = this.fsuid = 0;
    this.gid = this.egid = this.sgid = this.fsgid = 0;
    this.groups = [];
    this.umask = 0o022;
    this.root = null;
    this.cwd = null;
    this.fds = new Map();          // fd -> { file, cloexec }
    this.sigactions = [];
    for (let i = 0; i < NSIG; i++) this.sigactions.push({ handler: 0, flags: 0, mask: 0n });
    this.sigmask = 0n;
    this.pending = 0n;
    this.state = 'R';              // R runnable, S sleeping, Z zombie
    this.stopped = false;
    this.stopSig = 0;
    this.stopReported = true;
    this.contReported = true;
    this.exitInfo = null;          // { code } or { signal, core }
    this.waitQueues = [];
    this.waitTimer = null;
    this.childQ = new WaitQueue();
    this.sysState = null;          // per-syscall state kept across retries
    this.resume = null;            // what the syscall import returns on rewind
    this.rewinding = false;
    this.started = false;
    this.unwindReason = null;
    this.handlerDepth = 0;
    this.instance = null;
    this.exports = null;
    this.memory = null;
    this._buf = null;
    this.mm = null;
    this.asyncBuf = 0;
    this.scratch = 0;
    this.sj = new Map();
    this.argv = [];
    this.envp = [];
    this.comm = '';
    this.exe = null;
    this.exePath = '';
    this.ctty = null;
    this.execed = false;
    this.nice = 0;
    this.personality = 0;
    this.startTime = kernel.uptimeMs();
    this.cpuMs = 0;
    this.childCpuMs = 0;
    this.rlimits = new Map();
    this.itimer = null;
    this.queued = false;
  }

  // --- user memory --------------------------------------------------------
  refresh() {
    if (this._buf !== this.memory.buffer) {
      this._buf = this.memory.buffer;
      this._u8 = new Uint8Array(this._buf);
      this._dv = new DataView(this._buf);
    }
  }
  get u8() { this.refresh(); return this._u8; }
  get dv() { this.refresh(); return this._dv; }

  check(addr, len) {
    if (addr === 0 && len > 0) fail(E.EFAULT);
    if (addr + len > this.memory.buffer.byteLength) fail(E.EFAULT);
  }
  u32(a) { this.check(a, 4); return this.dv.getUint32(a, true); }
  i32(a) { this.check(a, 4); return this.dv.getInt32(a, true); }
  u16(a) { this.check(a, 2); return this.dv.getUint16(a, true); }
  u64(a) { this.check(a, 8); return Number(this.dv.getBigUint64(a, true)); }
  i64(a) { this.check(a, 8); return Number(this.dv.getBigInt64(a, true)); }
  big64(a) { this.check(a, 8); return this.dv.getBigUint64(a, true); }
  w8(a, v) { this.check(a, 1); this.u8[a] = v; }
  w16(a, v) { this.check(a, 2); this.dv.setUint16(a, v, true); }
  w32(a, v) { this.check(a, 4); this.dv.setUint32(a, v >>> 0, true); }
  wi32(a, v) { this.check(a, 4); this.dv.setInt32(a, v, true); }
  w64(a, v) { this.check(a, 8); this.dv.setBigInt64(a, BigInt(Math.trunc(v)), true); }
  wbig64(a, v) { this.check(a, 8); this.dv.setBigUint64(a, v, true); }
  bytes(a, n) { this.check(a, n); return this.u8.slice(a, a + n); }
  view(a, n) { this.check(a, n); return this.u8.subarray(a, a + n); }
  writeBytes(a, b) { this.check(a, b.length); this.u8.set(b, a); }
  zero(a, n) { this.check(a, n); this.u8.fill(0, a, a + n); }
  str(a, max = 4096) {
    if (a === 0) fail(E.EFAULT);
    const u8 = this.u8;
    let e = a;
    const lim = max === 0 ? u8.length : Math.min(u8.length, a + max);
    while (e < lim && u8[e] !== 0) e++;
    if (e >= u8.length) fail(E.EFAULT);
    if (e === lim) fail(E.ENAMETOOLONG);
    return dec.decode(u8.subarray(a, e));
  }
  strBytes(a) {
    const u8 = this.u8; let e = a;
    while (e < u8.length && u8[e] !== 0) e++;
    return u8.slice(a, e);
  }
  strArray(a) {
    const out = [];
    if (a === 0) return out;
    for (let i = 0; i < 1 << 16; i++) {
      const p = this.u32(a + i * 4);
      if (p === 0) break;
      out.push(this.str(p, 1 << 20));
    }
    return out;
  }
  writeStr(a, s, size) {         // NUL-terminated, truncated to size
    const b = enc.encode(s);
    const n = Math.min(b.length, size - 1);
    this.check(a, n + 1);
    this.u8.set(b.subarray(0, n), a);
    this.u8[a + n] = 0;
    return n;
  }

  // --- descriptors ---------------------------------------------------------
  getFile(fd) {
    const e = this.fds.get(fd);
    if (!e) fail(E.EBADF);
    return e.file;
  }
  allocFd(min = 0) {
    const lim = this.rlimit(7)[0];
    for (let fd = min; fd < lim; fd++) if (!this.fds.has(fd)) return fd;
    fail(E.EMFILE);
  }
  rlimit(res) {
    if (this.rlimits.has(res)) return this.rlimits.get(res);
    return this.kernel.defaultRlimit(res);
  }

  get stateChar() {
    if (this.state === 'Z') return 'Z';
    if (this.stopped) return 'T';
    if (this.state === 'R') return 'R';
    return 'S';
  }
}
