// Open file descriptions and the file operations for each kind of inode.
import { E, O, POLL, S } from './constants.js';
import { fail, isReg, isDir, isChr, isBlk, major, minor, nowTs } from './vfs.js';
import { enc } from './sched.js';

export class OpenFile {
  constructor(inode, flags, path, ops) {
    this.inode = inode;
    this.flags = flags;
    this.pos = 0;
    this.path = path;
    this.ops = ops;
    this.refs = 1;
  }
  get readable() { return (this.flags & O.ACCMODE) !== O.WRONLY && !(this.flags & O.PATH); }
  get writable() { const m = this.flags & O.ACCMODE; return (m === O.WRONLY || m === O.RDWR) && !(this.flags & O.PATH); }
}

// --- regular files on ramfs/tmpfs --------------------------------------------
export const regOps = {
  read(k, p, f, len) {
    const d = f.inode.readAt(f.pos, len);
    f.pos += d.length;
    return d.slice();
  },
  write(k, p, f, bytes) {
    const ino = f.inode;
    if (f.flags & O.APPEND) f.pos = ino.size;
    const fsz = p.rlimit(1)[0];
    if (fsz !== 0xffffffff && f.pos + bytes.length > fsz) { k.sendSignal(p, 25); fail(E.EFBIG); }
    const fs = ino.fs;
    if (fs.sizeLimit && fs.used + Math.max(0, f.pos + bytes.length - ino.size) > fs.sizeLimit) {
      const room = Math.max(0, fs.sizeLimit - fs.used - Math.max(0, f.pos - ino.size));
      if (room <= 0) fail(E.ENOSPC);
      bytes = bytes.subarray(0, room);
    }
    ino.writeAt(f.pos, bytes);
    f.pos += bytes.length;
    if (p.fsuid !== 0 && (ino.mode & (S.ISUID | S.ISGID))) ino.mode &= ~(S.ISUID | S.ISGID);
    return bytes.length;
  },
  poll() { return { mask: POLL.IN | POLL.OUT | POLL.RDNORM | POLL.WRNORM, queues: [] }; },
  ioctl(k, p, f, req, arg) {
    if ((req >>> 0) === 0x541B) { p.w32(arg, Math.max(0, f.inode.size - f.pos)); return 0; }
    fail(E.ENOTTY);
  },
  seekable: true,
  size(f) { return f.inode.size; },
};

// --- directories (read() -> EISDIR; getdents is handled by the syscall) ------
export const dirOps = {
  read() { fail(E.EISDIR); },
  write() { fail(E.EISDIR); },
  poll() { return { mask: POLL.IN | POLL.OUT, queues: [] }; },
  ioctl() { fail(E.ENOTTY); },
  seekable: true,
  size() { return 0; },
};

// --- generated (procfs/sysfs) files: content snapshotted at open ----------------
export const genOps = {
  read(k, p, f, len) {
    if (!f.snapshot) f.snapshot = toBytes(f.inode.gen(p, f));
    const d = f.snapshot.subarray(f.pos, f.pos + len);
    f.pos += d.length;
    return d.slice();
  },
  write(k, p, f, bytes) {
    if (!f.inode.store) fail(E.EINVAL);
    const r = f.inode.store(p, bytes, f);
    f.pos += bytes.length;
    return typeof r === 'number' ? r : bytes.length;
  },
  poll() { return { mask: POLL.IN | POLL.OUT | POLL.RDNORM, queues: [] }; },
  ioctl() { fail(E.ENOTTY); },
  seekable: true,
  size(f) { if (!f.snapshot) f.snapshot = toBytes(f.inode.gen(f.proc, f)); return f.snapshot.length; },
};

export function toBytes(x) {
  if (x instanceof Uint8Array) return x;
  return enc.encode(String(x));
}

// --- character devices -----------------------------------------------------------
export const nullOps = {
  read() { return new Uint8Array(0); },
  write(k, p, f, b) { return b.length; },
  poll() { return { mask: POLL.IN | POLL.OUT, queues: [] }; },
  ioctl() { fail(E.ENOTTY); },
  seekable: true, size() { return 0; }, noPos: true,
};
export const zeroOps = {
  read(k, p, f, len) { return new Uint8Array(Math.min(len, 1 << 20)); },
  write(k, p, f, b) { return b.length; },
  poll() { return { mask: POLL.IN | POLL.OUT, queues: [] }; },
  ioctl() { fail(E.ENOTTY); },
  seekable: true, size() { return 0; }, noPos: true,
};
export const fullOps = { ...zeroOps, write() { fail(E.ENOSPC); } };
function randomBytes(n) {
  const b = new Uint8Array(n);
  for (let i = 0; i < n; i += 65536) crypto.getRandomValues(b.subarray(i, Math.min(n, i + 65536)));
  return b;
}
export const randomOps = {
  read(k, p, f, len) { return randomBytes(Math.min(len, 1 << 20)); },
  write(k, p, f, b) { return b.length; },
  poll() { return { mask: POLL.IN | POLL.OUT, queues: [] }; },
  ioctl(k, p, f, req, arg) {
    if ((req >>> 0) === 0x80045200) { p.w32(arg, 256); return 0; }  // RNDGETENTCNT
    fail(E.EINVAL);
  },
  seekable: true, size() { return 0; }, noPos: true,
};
export const kmsgOps = {
  read(k, p, f, len) {
    if (f.kmsgIdx === undefined) f.kmsgIdx = 0;
    if (f.kmsgIdx >= k.klog.length) {
      if (f.flags & O.NONBLOCK) fail(E.EAGAIN);
      return k.block([k.klogQ]);
    }
    const e = k.klog[f.kmsgIdx++];
    const line = `${e.level},${f.kmsgIdx},${Math.floor(e.t * 1e6)},-;${e.msg}\n`;
    const b = enc.encode(line);
    if (b.length > len) fail(E.EINVAL);
    return b;
  },
  write(k, p, f, b) {
    let s = new TextDecoder().decode(b).replace(/\n$/, '');
    let lvl = 4;
    const m = /^<(\d)>/.exec(s);
    if (m) { lvl = +m[1]; s = s.slice(m[0].length); }
    k.log(lvl, s);
    return b.length;
  },
  poll(k) { return { mask: POLL.OUT, queues: [] }; },
  ioctl() { fail(E.ENOTTY); },
  seekable: false,
};
export const enxio = { open() { fail(E.ENXIO); } };

// --- block devices: a simple sparse memory-backed disk ------------------------------
export class BlockDev {
  constructor(name, sizeBytes) { this.name = name; this.size = sizeBytes; this.chunks = new Map(); }
  read(pos, len) {
    len = Math.max(0, Math.min(len, this.size - pos));
    const out = new Uint8Array(len);
    for (let i = 0; i < len;) {
      const c = Math.floor((pos + i) / 65536), off = (pos + i) % 65536, n = Math.min(65536 - off, len - i);
      const ch = this.chunks.get(c);
      if (ch) out.set(ch.subarray(off, off + n), i);
      i += n;
    }
    return out;
  }
  write(pos, bytes) {
    const len = Math.max(0, Math.min(bytes.length, this.size - pos));
    for (let i = 0; i < len;) {
      const c = Math.floor((pos + i) / 65536), off = (pos + i) % 65536, n = Math.min(65536 - off, len - i);
      let ch = this.chunks.get(c);
      if (!ch) { ch = new Uint8Array(65536); this.chunks.set(c, ch); }
      ch.set(bytes.subarray(i, i + n), off);
      i += n;
    }
    return len;
  }
}
const BLKGETSIZE = 0x1260, BLKGETSIZE64 = 0x80041272, BLKSSZGET = 0x1268, BLKFLSBUF = 0x1261,
  BLKRRPART = 0x125f, BLKROGET = 0x125e, BLKBSZGET = 0x80041270, LOOP_GET_STATUS64 = 0x4c05,
  LOOP_GET_STATUS = 0x4c03, LOOP_CTL_GET_FREE = 0x4c82;
export const blockOps = {
  open(k, p, f) {
    const dev = k.blockDevs.get(f.inode.rdev);
    if (!dev) fail(E.ENXIO);
    f.bdev = dev;
  },
  read(k, p, f, len) { const d = f.bdev.read(f.pos, len); f.pos += d.length; return d; },
  write(k, p, f, b) {
    if (f.pos >= f.bdev.size && b.length) fail(E.ENOSPC);
    const n = f.bdev.write(f.pos, b); f.pos += n; return n;
  },
  poll() { return { mask: POLL.IN | POLL.OUT, queues: [] }; },
  ioctl(k, p, f, req, arg) {
    switch (req >>> 0) {
      case BLKGETSIZE: p.w32(arg, Math.floor(f.bdev.size / 512)); return 0;
      case BLKGETSIZE64: p.w64(arg, f.bdev.size); return 0;
      case BLKSSZGET: p.w32(arg, 512); return 0;
      case BLKBSZGET: p.w32(arg, 4096); return 0;
      case BLKROGET: p.w32(arg, 0); return 0;
      case BLKFLSBUF: case BLKRRPART: return 0;
      case LOOP_GET_STATUS64: case LOOP_GET_STATUS: if (f.bdev.loop) fail(E.ENXIO); break;
    }
    fail(E.ENOTTY);
  },
  seekable: true,
  size(f) { return f.bdev.size; },
};

// RTC (/dev/rtc0) — RTC_RD_TIME returns the host clock (UTC).
const RTC_RD_TIME = 0x80247009, RTC_SET_TIME = 0x4024700a, RTC_UIE_ON = 0x7003, RTC_UIE_OFF = 0x7004;
export const rtcOps = {
  read(k, p, f, len) { return k.block([], 1000); },
  write() { fail(E.EINVAL); },
  poll() { return { mask: 0, queues: [] }; },
  ioctl(k, p, f, req, arg) {
    switch (req >>> 0) {
      case RTC_RD_TIME: {
        const d = new Date(k.realtimeMs());
        const v = [d.getUTCSeconds(), d.getUTCMinutes(), d.getUTCHours(), d.getUTCDate(), d.getUTCMonth(),
          d.getUTCFullYear() - 1900, d.getUTCDay(), 0, 0];
        v.forEach((x, i) => p.wi32(arg + i * 4, x));
        return 0;
      }
      case RTC_SET_TIME: if (p.euid !== 0) fail(E.EACCES); return 0;
      case RTC_UIE_ON: case RTC_UIE_OFF: return 0;
    }
    fail(E.ENOTTY);
  },
  seekable: false,
};

// rdev -> ops, for character devices
export function charDevOps(k, rdev) {
  const ma = major(rdev), mi = minor(rdev);
  if (ma === 1) {
    switch (mi) {
      case 3: return nullOps; case 5: return zeroOps; case 7: return fullOps;
      case 8: case 9: return randomOps; case 11: return kmsgOps;
      case 1: case 2: case 4: return { open() { fail(E.EPERM); } };
    }
  }
  if (ma === 4 || (ma === 5 && mi <= 1)) return 'tty';
  if (ma === 5 && mi === 2) return 'ptmx';
  if (ma === 136) return 'pts';
  if (ma === 253 && mi === 0) return rtcOps;  // rtc0
  if (ma === 10) {
    if (mi === 183) return randomOps;          // hwrng
    return enxio;
  }
  return enxio;
}
