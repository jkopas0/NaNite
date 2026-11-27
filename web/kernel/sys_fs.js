// File and filesystem system calls.
import { E, O, AT, S, POLL } from './constants.js';
import {
  fail, isDir, isReg, isLnk, isChr, isBlk, isFifo, isSock, dtype, major, minor,
  nowTs, Inode, decodeUserDev, KError,
} from './vfs.js';
import { OpenFile, regOps, dirOps, genOps, charDevOps, blockOps } from './files.js';
import { ttyOps } from './tty.js';
import { Pipe, pipeOps } from './pipe.js';
import { Block, enc, dec } from './sched.js';

const UTIME_NOW = 0x3fffffff, UTIME_OMIT = 0x3ffffffe;
const BOGO_DIRENT = 20;
const MAGIC = {
  tmpfs: 0x01021994, rootfs: 0x01021994, devtmpfs: 0x01021994, ramfs: 0x858458f6,
  proc: 0x9fa0, sysfs: 0x62656572, devpts: 0x1cd1, pipefs: 0x50495045, sockfs: 0x534f434b,
};
export const pathOps = {
  read() { fail(E.EBADF); }, write() { fail(E.EBADF); },
  poll() { return { mask: POLL.NVAL, queues: [] }; }, ioctl() { fail(E.EBADF); },
};

function normalize(p, cwdPath, path) {
  const abs = path.startsWith('/') ? path : cwdPath + '/' + path;
  const out = [];
  for (const c of abs.split('/')) {
    if (!c || c === '.') continue;
    if (c === '..') out.pop(); else out.push(c);
  }
  return '/' + out.join('/');
}

export function installFs(K) {
  const P = K.prototype;

  P.baseDir = function (p, dirfd) {
    if (dirfd === AT.FDCWD) return p.cwd;
    const f = p.getFile(dirfd);
    if (!isDir(f.inode.mode)) fail(E.ENOTDIR);
    return f.inode;
  };
  P.displayPath = function (p, dirfd, path) {
    let base;
    if (path.startsWith('/')) base = '/';
    else if (dirfd === AT.FDCWD) base = this.vfs.pathOf(p, p.cwd) || '/';
    else { const f = p.fds.get(dirfd); base = f ? f.file.path : '/'; }
    return normalize(p, base, path);
  };

  // Look up an inode for a syscall taking (dirfd, path, flags).
  P.lookupAt = function (p, dirfd, pathPtr, flags, followDefault = true) {
    const path = p.str(pathPtr);
    if (path === '') {
      if (!(flags & AT.EMPTY_PATH)) fail(E.ENOENT);
      return dirfd === AT.FDCWD ? p.cwd : p.getFile(dirfd).inode;
    }
    const follow = followDefault ? !(flags & AT.SYMLINK_NOFOLLOW) : !!(flags & AT.SYMLINK_FOLLOW);
    return this.vfs.resolve(p, this.baseDir(p, dirfd), path, follow);
  };

  P.mayWriteDir = function (p, dir) {
    if (!isDir(dir.mode)) fail(E.ENOTDIR);
    if (dir.fs.readonly) fail(E.EROFS);
    if (dir.dyn) fail(E.EACCES);
    if (!this.permission(p, dir, 3)) fail(E.EACCES);
  };
  P.stickyCheck = function (p, dir, ino) {
    if ((dir.mode & S.ISVTX) && p.fsuid !== 0 && ino.uid !== p.fsuid && dir.uid !== p.fsuid) fail(E.EPERM);
  };

  P.newFd = function (p, file, cloexec, min = 0) {
    const fd = p.allocFd(min);
    p.fds.set(fd, { file, cloexec: !!cloexec });
    return fd;
  };

  // Create an OpenFile for an inode, running device/fifo open logic.
  P.openInode = function (p, ino, flags, path) {
    if (flags & O.PATH) return new OpenFile(ino, flags, path, pathOps);
    const t = ino.mode & S.IFMT;
    let ops;
    if (t === S.IFREG) ops = ino.gen ? genOps : regOps;
    else if (t === S.IFDIR) ops = dirOps;
    else if (t === S.IFCHR) {
      if (ino.fs.nodev) fail(E.EACCES);
      ops = ino.chrOps || charDevOps(this, ino.rdev);
      if (ops === 'tty') return this.openTty(p, ino, flags, path);
      if (ops === 'ptmx' || ops === 'pts') return this.openPty(p, ino, flags, path, ops);
    } else if (t === S.IFBLK) {
      if (ino.fs.nodev) fail(E.EACCES);
      ops = blockOps;
    } else if (t === S.IFIFO) return this.openFifo(p, ino, flags, path);
    else fail(E.ENXIO);
    const f = new OpenFile(ino, flags & ~(O.CREAT | O.EXCL | O.NOCTTY | O.TRUNC), path, ops);
    f.proc = p;
    if (ops.open) ops.open(this, p, f);
    return f;
  };

  P.openTty = function (p, ino, flags, path) {
    const ma = major(ino.rdev), mi = minor(ino.rdev);
    let tty, noctty = !!(flags & O.NOCTTY);
    if (ma === 5 && mi === 0) { tty = p.ctty; if (!tty) fail(E.ENXIO); noctty = true; }
    else if (ma === 5 && mi === 1) { tty = this.consoleTty; noctty = true; }
    else if (ma === 4 && mi === 0) { tty = this.getVt(this.activeVt || 1); noctty = true; }
    else if (ma === 4 && mi < 64) tty = this.getVt(mi);
    else fail(E.EIO);
    if (!tty) fail(E.ENXIO);
    if (!noctty && p.sid === p.pid && !p.ctty && !tty.session) {
      tty.session = p.sid; tty.pgrp = p.pgid; p.ctty = tty;
    }
    const f = new OpenFile(ino, flags & ~(O.CREAT | O.EXCL | O.NOCTTY | O.TRUNC), path, ttyOps);
    f.tty = tty;
    return f;
  };

  P.openPty = function () { fail(E.ENXIO); };

  P.openFifo = function (p, ino, flags, path) {
    const pipe = ino.pipe || (ino.pipe = new Pipe());
    const acc = flags & O.ACCMODE;
    const nb = !!(flags & O.NONBLOCK);
    let st = p.sysState && p.sysState.fifo ? p.sysState : null;
    if (!st) {
      if (acc === O.WRONLY && nb && pipe.readers === 0) fail(E.ENXIO);
      const f = new OpenFile(ino, flags & ~(O.CREAT | O.EXCL | O.NOCTTY | O.TRUNC), path, pipeOps);
      f.pipe = pipe;
      if (acc !== O.WRONLY) { pipe.readers++; pipe.rOpens++; }
      if (acc !== O.RDONLY) { pipe.writers++; pipe.wOpens++; }
      pipe.openQ.wakeAll(this);
      pipe.readQ.wakeAll(this);
      st = p.sysState = { fifo: f, r0: pipe.rOpens, w0: pipe.wOpens };
    }
    const f = st.fifo;
    if (!nb) {
      if (acc === O.RDONLY && pipe.writers === 0 && pipe.wOpens === st.w0) throw new FifoWait(pipe.openQ);
      if (acc === O.WRONLY && pipe.readers === 0 && pipe.rOpens === st.r0) throw new FifoWait(pipe.openQ);
    }
    return f;
  };

  // ---- open/close ---------------------------------------------------------------
  P.sys_openat = function (p, dirfd, pathPtr, flags, mode) {
    const path = p.str(pathPtr);
    let ino, created = false;
    const acc = flags & O.ACCMODE;
    if (!p.sysState || !p.sysState.fifo) {
      const base = this.baseDir(p, dirfd);
      if (flags & O.CREAT) {
        const r = this.vfs.resolveParent(p, base, path);
        ino = r.inode;
        if (ino && isLnk(ino.mode)) {
          if (flags & O.EXCL) fail(E.EEXIST);
          if (flags & O.NOFOLLOW) fail(E.ELOOP);
          ino = this.vfs.resolve(p, base, path, true);
        }
        if (ino) {
          if (flags & O.EXCL) fail(E.EEXIST);
          if (isDir(ino.mode)) fail(E.EISDIR);
        } else {
          if (r.trailingSlash) fail(E.EISDIR);
          this.mayWriteDir(p, r.dir);
          const sgid = (r.dir.mode & S.ISGID) !== 0;
          ino = this.vfs.create(r.dir, r.name, S.IFREG | (mode & 0o7777 & ~p.umask), p.fsuid, sgid ? r.dir.gid : p.fsgid);
          created = true;
        }
      } else {
        ino = this.vfs.resolve(p, base, path, !(flags & O.NOFOLLOW));
        if (isLnk(ino.mode) && !(flags & O.PATH)) fail(E.ELOOP);
      }
      if ((flags & O.DIRECTORY) && !isDir(ino.mode)) fail(E.ENOTDIR);
      if (!(flags & O.PATH) && !created) {
        let need = 0;
        if (acc === O.RDONLY || acc === O.RDWR) need |= 4;
        if (acc === O.WRONLY || acc === O.RDWR) need |= 2;
        if ((flags & O.TRUNC) && acc !== O.RDONLY) need |= 2;
        if (isDir(ino.mode) && (need & 2)) fail(E.EISDIR);
        if (!this.permission(p, ino, need)) fail(E.EACCES);
        if ((need & 2) && ino.fs.readonly && !isChr(ino.mode) && !isBlk(ino.mode) && !isFifo(ino.mode)) fail(E.EROFS);
      }
      if ((flags & O.TRUNC) && isReg(ino.mode) && acc !== O.RDONLY && !ino.gen) ino.truncate(0);
    } else {
      ino = p.sysState.fifo.inode;
    }
    let file;
    try {
      file = this.openInode(p, ino, flags, this.displayPath(p, dirfd, path));
    } catch (e) {
      if (e instanceof FifoWait) return this.block([e.queue]);
      throw e;
    }
    return this.newFd(p, file, flags & O.CLOEXEC);
  };

  P.sys_close = function (p, fd) { this.closeFd(p, fd); return 0; };

  // ---- read/write ------------------------------------------------------------------
  P.sys_read = function (p, fd, buf, len) {
    const f = p.getFile(fd);
    if (!f.readable) fail(E.EBADF);
    len = Math.min(len >>> 0, 1 << 22);
    p.check(buf >>> 0, len);
    const r = f.ops.read(this, p, f, len);
    if (r instanceof Block) return r;
    p.writeBytes(buf >>> 0, r);
    if (f.inode) f.inode.atime = nowTs();
    return r.length;
  };
  P.sys_write = function (p, fd, buf, len) {
    const f = p.getFile(fd);
    if (!f.writable) fail(E.EBADF);
    len = len >>> 0;
    const r = f.ops.write(this, p, f, p.bytes(buf >>> 0, len));
    return r;
  };
  P.readIov = function (p, iov, cnt) {
    const v = [];
    for (let i = 0; i < cnt; i++) v.push([p.u32(iov + i * 8), p.u32(iov + i * 8 + 4)]);
    return v;
  };
  P.sys_readv = function (p, fd, iov, cnt) {
    const f = p.getFile(fd);
    if (!f.readable) fail(E.EBADF);
    const v = this.readIov(p, iov >>> 0, cnt);
    const total = v.reduce((s, x) => s + x[1], 0);
    const r = f.ops.read(this, p, f, total);
    if (r instanceof Block) return r;
    let off = 0;
    for (const [base, len] of v) {
      if (off >= r.length) break;
      const n = Math.min(len, r.length - off);
      p.writeBytes(base, r.subarray(off, off + n));
      off += n;
    }
    return r.length;
  };
  P.sys_writev = function (p, fd, iov, cnt) {
    const f = p.getFile(fd);
    if (!f.writable) fail(E.EBADF);
    const v = this.readIov(p, iov >>> 0, cnt);
    const total = v.reduce((s, x) => s + x[1], 0);
    const data = new Uint8Array(total);
    let off = 0;
    for (const [base, len] of v) { data.set(p.view(base, len), off); off += len; }
    return f.ops.write(this, p, f, data);
  };
  P.sys_pread64 = function (p, fd, buf, len, lo, hi) {
    const f = p.getFile(fd);
    if (!f.readable) fail(E.EBADF);
    if (!f.ops.seekable) fail(E.ESPIPE);
    const save = f.pos;
    f.pos = (lo >>> 0) + hi * 4294967296;
    try {
      const r = f.ops.read(this, p, f, Math.min(len >>> 0, 1 << 22));
      if (r instanceof Block) return r;
      p.writeBytes(buf >>> 0, r);
      return r.length;
    } finally { f.pos = save; }
  };
  P.sys_pwrite64 = function (p, fd, buf, len, lo, hi) {
    const f = p.getFile(fd);
    if (!f.writable) fail(E.EBADF);
    if (!f.ops.seekable) fail(E.ESPIPE);
    const save = f.pos, fl = f.flags;
    f.pos = (lo >>> 0) + hi * 4294967296;
    f.flags &= ~O.APPEND;
    try { return f.ops.write(this, p, f, p.bytes(buf >>> 0, len >>> 0)); }
    finally { f.pos = save; f.flags = fl; }
  };
  P.sys_preadv = function (p, fd, iov, cnt, lo, hi) {
    const f = p.getFile(fd);
    const save = f.pos;
    f.pos = (lo >>> 0) + hi * 4294967296;
    try { return this.sys_readv(p, fd, iov, cnt); } finally { f.pos = save; }
  };
  P.sys_pwritev = function (p, fd, iov, cnt, lo, hi) {
    const f = p.getFile(fd);
    const save = f.pos;
    f.pos = (lo >>> 0) + hi * 4294967296;
    try { return this.sys_writev(p, fd, iov, cnt); } finally { f.pos = save; }
  };
  P.sys__llseek = function (p, fd, hi, lo, resPtr, whence) {
    const f = p.getFile(fd);
    if (!f.ops.seekable) fail(E.ESPIPE);
    const off = (lo >>> 0) + hi * 4294967296;
    let np;
    if (f.ops.noPos) np = 0;
    else if (whence === 0) np = off;
    else if (whence === 1) np = f.pos + off;
    else if (whence === 2) np = (f.ops.size ? f.ops.size(f) : 0) + off;
    else if (whence === 3) { const sz = f.ops.size(f); if (off >= sz) fail(E.ENXIO); np = off; }
    else if (whence === 4) { const sz = f.ops.size(f); if (off >= sz) fail(E.ENXIO); np = sz; }
    else fail(E.EINVAL);
    if (np < 0) fail(E.EINVAL);
    f.pos = np;
    if (isDir(f.inode.mode) && np === 0) f.dirents = null;
    p.w64(resPtr >>> 0, np);
    return 0;
  };
  P.sys_sendfile64 = function () { return -E.EINVAL; };
  P.sys_copy_file_range = function () { return -E.ENOSYS; };

  // ---- directories ------------------------------------------------------------------
  P.sys_getdents64 = function (p, fd, buf, count) {
    const f = p.getFile(fd);
    const dir = f.inode;
    if (!isDir(dir.mode)) fail(E.ENOTDIR);
    if (!f.dirents || f.pos === 0) {
      const ents = [['.', dir], ['..', this.vfs.parentOf(p, dir)]];
      const list = this.vfs.dirList(dir);
      if (dir.dyn) ents.push(...list); else ents.push(...list.reverse());
      f.dirents = ents;
      if (f.pos === 0) f.pos = 0;
    }
    buf >>>= 0; count >>>= 0;
    let off = 0, written = 0;
    while (f.pos < f.dirents.length) {
      const [name, ino0] = f.dirents[f.pos];
      const ino = this.vfs.crossMount(ino0);
      const nb = enc.encode(name);
      const reclen = (19 + nb.length + 1 + 7) & ~7;
      if (off + reclen > count) {
        if (written === 0) fail(E.EINVAL);
        break;
      }
      p.check(buf + off, reclen);
      p.zero(buf + off, reclen);
      p.w64(buf + off, ino.ino);
      p.w64(buf + off + 8, f.pos + 1);
      p.w16(buf + off + 16, reclen);
      p.w8(buf + off + 18, dtype(ino.mode));
      p.writeBytes(buf + off + 19, nb);
      off += reclen;
      written++;
      f.pos++;
    }
    dir.atime = nowTs();
    return off;
  };

  // ---- stat --------------------------------------------------------------------------
  P.inodeSize = function (ino) {
    const t = ino.fs.type;
    if (isReg(ino.mode)) return ino.gen ? (ino.genSize ?? (t === 'sysfs' ? 4096 : 0)) : ino.size;
    if (isLnk(ino.mode)) return ino.readlinkFn ? 0 : enc.encode(ino.target).length;
    if (isDir(ino.mode)) {
      if (t === 'tmpfs' || t === 'rootfs' || t === 'devtmpfs') return (ino.entries.size + 2) * BOGO_DIRENT;
      return 0;
    }
    return 0;
  };
  P.inodeBlocks = function (ino) {
    const t = ino.fs.type;
    if (t === 'proc' || t === 'sysfs' || t === 'devpts') return 0;
    if (isReg(ino.mode) && !ino.gen) return Math.ceil(ino.size / 4096) * 8;
    if (isLnk(ino.mode) && enc.encode(ino.target).length >= 128) return 8;
    return 0;
  };
  P.fillStatx = function (p, ino, b) {
    p.zero(b, 256);
    p.w32(b, 0x7ff);
    p.w32(b + 4, 4096);
    p.w32(b + 16, ino.nlink);
    p.w32(b + 20, ino.uid);
    p.w32(b + 24, ino.gid);
    p.w16(b + 28, ino.mode);
    p.w64(b + 32, ino.ino);
    p.w64(b + 40, this.inodeSize(ino));
    p.w64(b + 48, this.inodeBlocks(ino));
    const ts = (o, t) => { p.w64(b + o, t.sec); p.w32(b + o + 8, t.nsec); };
    ts(64, ino.atime); ts(80, ino.ctime); ts(96, ino.ctime); ts(112, ino.mtime);
    p.w32(b + 128, major(ino.rdev)); p.w32(b + 132, minor(ino.rdev));
    p.w32(b + 136, major(ino.fs.dev)); p.w32(b + 140, minor(ino.fs.dev));
  };
  P.sys_statx = function (p, dirfd, pathPtr, flags, mask, buf) {
    const ino = this.lookupAt(p, dirfd, pathPtr, flags);
    this.fillStatx(p, ino, buf >>> 0);
    return 0;
  };
  P.sys_readlinkat = function (p, dirfd, pathPtr, buf, size) {
    const path = p.str(pathPtr);
    const ino = path === '' ? (dirfd === AT.FDCWD ? p.cwd : p.getFile(dirfd).inode)
      : this.vfs.resolve(p, this.baseDir(p, dirfd), path, false);
    if (!isLnk(ino.mode)) fail(E.EINVAL);
    if ((size | 0) <= 0) fail(E.EINVAL);
    const t = enc.encode(this.vfs.readlink(ino, p));
    const n = Math.min(t.length, size >>> 0);
    p.writeBytes(buf >>> 0, t.subarray(0, n));
    ino.atime = nowTs();
    return n;
  };
  P.sys_faccessat2 = function (p, dirfd, pathPtr, mode, flags) {
    const ino = this.lookupAt(p, dirfd, pathPtr, flags);
    if (mode === 0) return 0;
    if ((mode & 2) && ino.fs.readonly && !isChr(ino.mode) && !isBlk(ino.mode)) fail(E.EROFS);
    if (!this.permission(p, ino, mode & 7, !(flags & AT.EACCESS))) fail(E.EACCES);
    return 0;
  };
  P.sys_faccessat = function (p, dirfd, pathPtr, mode) { return this.sys_faccessat2(p, dirfd, pathPtr, mode, 0); };

  P.statfsFill = function (p, ino, b) {
    const fs = ino.fs;
    const m = this.vfs.mounts.find(x => x.fs === fs) || this.vfs.rootMount;
    p.zero(b, 84);
    const type = fs.type;
    p.w32(b, MAGIC[type] ?? 0x858458f6);
    p.w32(b + 4, 4096);
    let blocks = 0, bfree = 0, files = 0, ffree = 0;
    if (type === 'tmpfs' || type === 'rootfs' || type === 'devtmpfs') {
      const limit = fs.sizeLimit || Math.floor(this.memTotalBytes() / 2);
      blocks = Math.floor(limit / 4096);
      bfree = Math.max(0, blocks - Math.ceil(fs.used / 4096));
      files = fs.inodeLimit || Math.floor(this.memTotalBytes() / 8192);
      ffree = Math.max(0, files - fs.inodes);
    }
    p.w64(b + 8, blocks); p.w64(b + 16, bfree); p.w64(b + 24, bfree);
    p.w64(b + 32, files); p.w64(b + 40, ffree);
    p.w32(b + 56, 255); p.w32(b + 60, 4096);
    let fl = 0x20;  // ST_VALID
    const o = (m.opts || '').split(',');
    if (o.includes('ro')) fl |= 1;
    if (o.includes('nosuid')) fl |= 2;
    if (o.includes('nodev')) fl |= 4;
    if (o.includes('noexec')) fl |= 8;
    if (o.includes('relatime')) fl |= 0x1000;
    p.w32(b + 64, fl);
  };
  P.sys_statfs64 = function (p, pathPtr, size, buf) {
    const ino = this.vfs.resolve(p, p.cwd, p.str(pathPtr), true);
    this.statfsFill(p, ino, buf >>> 0); return 0;
  };
  P.sys_fstatfs64 = function (p, fd, size, buf) {
    this.statfsFill(p, p.getFile(fd).inode, buf >>> 0); return 0;
  };

  // ---- namespace operations -----------------------------------------------------------
  P.sys_mkdirat = function (p, dirfd, pathPtr, mode) {
    const r = this.vfs.resolveParent(p, this.baseDir(p, dirfd), p.str(pathPtr));
    if (r.inode) fail(E.EEXIST);
    this.mayWriteDir(p, r.dir);
    const sgid = (r.dir.mode & S.ISGID) !== 0;
    this.vfs.create(r.dir, r.name, S.IFDIR | (mode & 0o1777 & ~p.umask) | (sgid ? S.ISGID : 0), p.fsuid, sgid ? r.dir.gid : p.fsgid);
    return 0;
  };
  P.sys_mknodat = function (p, dirfd, pathPtr, mode, dev) {
    const r = this.vfs.resolveParent(p, this.baseDir(p, dirfd), p.str(pathPtr));
    if (r.inode) fail(E.EEXIST);
    let type = mode & S.IFMT;
    if (type === 0) type = S.IFREG;
    if ((type === S.IFCHR || type === S.IFBLK) && p.euid !== 0) fail(E.EPERM);
    if (![S.IFREG, S.IFCHR, S.IFBLK, S.IFIFO, S.IFSOCK].includes(type)) fail(E.EINVAL);
    this.mayWriteDir(p, r.dir);
    const sgid = (r.dir.mode & S.ISGID) !== 0;
    this.vfs.create(r.dir, r.name, type | (mode & 0o7777 & ~p.umask), p.fsuid, sgid ? r.dir.gid : p.fsgid,
      (type === S.IFCHR || type === S.IFBLK) ? decodeUserDev(dev >>> 0) : 0);
    return 0;
  };
  P.sys_unlinkat = function (p, dirfd, pathPtr, flags) {
    const r = this.vfs.resolveParent(p, this.baseDir(p, dirfd), p.str(pathPtr));
    if (flags & AT.REMOVEDIR) {
      if (r.name === '.') fail(E.EINVAL);
      if (r.name === '..') fail(E.ENOTEMPTY);
      if (!r.inode) fail(E.ENOENT);
      if (!isDir(r.inode.mode)) fail(E.ENOTDIR);
      this.mayWriteDir(p, r.dir);
      this.stickyCheck(p, r.dir, r.inode);
      if (r.inode.mount || r.inode === p.root) fail(E.EBUSY);
      this.vfs.rmdir(r.dir, r.name);
    } else {
      if (!r.inode) fail(E.ENOENT);
      if (r.trailingSlash && !isDir(r.inode.mode)) fail(E.ENOTDIR);
      if (isDir(r.inode.mode)) fail(E.EISDIR);
      this.mayWriteDir(p, r.dir);
      this.stickyCheck(p, r.dir, r.inode);
      this.vfs.unlink(r.dir, r.name);
    }
    return 0;
  };
  P.sys_symlinkat = function (p, targetPtr, dirfd, pathPtr) {
    const target = p.str(targetPtr);
    const r = this.vfs.resolveParent(p, this.baseDir(p, dirfd), p.str(pathPtr));
    if (r.inode) fail(E.EEXIST);
    if (r.trailingSlash) fail(E.ENOENT);
    this.mayWriteDir(p, r.dir);
    const ino = this.vfs.create(r.dir, r.name, S.IFLNK | 0o777, p.fsuid, p.fsgid);
    ino.target = target;
    return 0;
  };
  P.sys_linkat = function (p, odirfd, oldPtr, ndirfd, newPtr, flags) {
    const src = this.lookupAt(p, odirfd, oldPtr, flags, false);
    const r = this.vfs.resolveParent(p, this.baseDir(p, ndirfd), p.str(newPtr));
    if (r.inode) fail(E.EEXIST);
    if (isDir(src.mode)) fail(E.EPERM);
    this.mayWriteDir(p, r.dir);
    if (src.fs !== r.dir.fs) fail(E.EXDEV);
    this.vfs.link(r.dir, r.name, src);
    return 0;
  };
  P.sys_renameat2 = function (p, odirfd, oldPtr, ndirfd, newPtr, flags) {
    const r1 = this.vfs.resolveParent(p, this.baseDir(p, odirfd), p.str(oldPtr));
    const r2 = this.vfs.resolveParent(p, this.baseDir(p, ndirfd), p.str(newPtr));
    if (!r1.inode) fail(E.ENOENT);
    if (r1.name === '.' || r1.name === '..' || r2.name === '.' || r2.name === '..') fail(E.EBUSY);
    if (r1.trailingSlash && !isDir(r1.inode.mode)) fail(E.ENOTDIR);
    if (r2.trailingSlash && !isDir(r1.inode.mode)) fail(E.ENOTDIR);
    this.mayWriteDir(p, r1.dir);
    this.mayWriteDir(p, r2.dir);
    this.stickyCheck(p, r1.dir, r1.inode);
    if (r2.inode) this.stickyCheck(p, r2.dir, r2.inode);
    if (r1.dir.fs !== r2.dir.fs || r1.inode.mount) fail(r1.inode.mount ? E.EBUSY : E.EXDEV);
    if ((flags & 1) && r2.inode) fail(E.EEXIST);       // RENAME_NOREPLACE
    if (flags & 2) {                                      // RENAME_EXCHANGE
      if (!r2.inode) fail(E.ENOENT);
      r1.dir.entries.set(r1.name, r2.inode);
      r2.dir.entries.set(r2.name, r1.inode);
      for (const [d, n, i] of [[r1.dir, r1.name, r2.inode], [r2.dir, r2.name, r1.inode]]) if (isDir(i.mode)) { i.parent = d; i.name = n; }
      return 0;
    }
    this.vfs.rename(r1.dir, r1.name, r2.dir, r2.name);
    return 0;
  };
  P.sys_chdir = function (p, pathPtr) {
    const ino = this.vfs.resolve(p, p.cwd, p.str(pathPtr), true);
    if (!isDir(ino.mode)) fail(E.ENOTDIR);
    if (!this.permission(p, ino, 1)) fail(E.EACCES);
    p.cwd = ino;
    return 0;
  };
  P.sys_fchdir = function (p, fd) {
    const ino = p.getFile(fd).inode;
    if (!isDir(ino.mode)) fail(E.ENOTDIR);
    if (!this.permission(p, ino, 1)) fail(E.EACCES);
    p.cwd = ino;
    return 0;
  };
  P.sys_chroot = function (p, pathPtr) {
    const ino = this.vfs.resolve(p, p.cwd, p.str(pathPtr), true);
    if (!isDir(ino.mode)) fail(E.ENOTDIR);
    if (p.euid !== 0) fail(E.EPERM);
    p.root = ino;
    return 0;
  };
  P.sys_getcwd = function (p, buf, size) {
    let path = this.vfs.pathOf(p, p.cwd);
    if (path === null) fail(E.ENOENT);
    const b = enc.encode(path);
    if (b.length + 1 > (size >>> 0)) fail(E.ERANGE);
    p.writeBytes(buf >>> 0, b);
    p.w8((buf >>> 0) + b.length, 0);
    return b.length + 1;
  };

  // ---- attributes -------------------------------------------------------------------
  P.chmodInode = function (p, ino, mode) {
    if (p.fsuid !== 0 && p.fsuid !== ino.uid) fail(E.EPERM);
    if (ino.fs.readonly) fail(E.EROFS);
    mode &= 0o7777;
    if (p.fsuid !== 0 && ino.gid !== p.fsgid && !p.groups.includes(ino.gid)) mode &= ~S.ISGID;
    ino.mode = (ino.mode & S.IFMT) | mode;
    ino.ctime = nowTs();
    return 0;
  };
  P.sys_fchmod = function (p, fd, mode) { return this.chmodInode(p, p.getFile(fd).inode, mode); };
  P.sys_fchmodat = function (p, dirfd, pathPtr, mode) { return this.chmodInode(p, this.lookupAt(p, dirfd, pathPtr, 0), mode); };
  P.sys_fchmodat2 = function (p, dirfd, pathPtr, mode, flags) {
    const ino = this.lookupAt(p, dirfd, pathPtr, flags);
    if (isLnk(ino.mode)) fail(E.EOPNOTSUPP);
    return this.chmodInode(p, ino, mode);
  };
  P.chownInode = function (p, ino, uid, gid) {
    uid = uid >>> 0; gid = gid >>> 0;
    const U = uid === 0xffffffff ? ino.uid : uid;
    const G = gid === 0xffffffff ? ino.gid : gid;
    if (ino.fs.readonly) fail(E.EROFS);
    if (p.fsuid !== 0) {
      if (U !== ino.uid) fail(E.EPERM);
      if (G !== ino.gid && (p.fsuid !== ino.uid || (G !== p.fsgid && !p.groups.includes(G)))) fail(E.EPERM);
      if (p.fsuid !== ino.uid && (U !== ino.uid || G !== ino.gid)) fail(E.EPERM);
    }
    if (!isDir(ino.mode) && (uid !== 0xffffffff || gid !== 0xffffffff)) {
      if (!isLnk(ino.mode)) {
        ino.mode &= ~S.ISUID;
        if ((ino.mode & S.ISGID) && (ino.mode & 0o010)) ino.mode &= ~S.ISGID;
      }
    }
    ino.uid = U; ino.gid = G;
    ino.ctime = nowTs();
    return 0;
  };
  P.sys_fchown = function (p, fd, u, g) { return this.chownInode(p, p.getFile(fd).inode, u, g); };
  P.sys_fchownat = function (p, dirfd, pathPtr, u, g, flags) {
    return this.chownInode(p, this.lookupAt(p, dirfd, pathPtr, flags), u, g);
  };
  P.sys_utimensat_time64 = function (p, dirfd, pathPtr, times, flags) {
    const ino = pathPtr === 0 ? (dirfd === AT.FDCWD ? p.cwd : p.getFile(dirfd).inode)
      : this.lookupAt(p, dirfd, pathPtr, flags);
    const now = nowTs();
    let at = now, mt = now, setAny = true;
    if (times) {
      const rd = (o) => {
        const ns = p.u32(times + o + 8);
        if (ns === UTIME_NOW) return now;
        if (ns === UTIME_OMIT) return null;
        if (ns >= 1e9) fail(E.EINVAL);
        return { sec: p.i64(times + o), nsec: ns };
      };
      at = rd(0); mt = rd(16);
      const explicit = (at && at !== now) || (mt && mt !== now);
      if (explicit && p.fsuid !== 0 && p.fsuid !== ino.uid) fail(E.EPERM);
      setAny = at || mt;
    }
    if (!times || (at === now && mt === now)) {
      if (p.fsuid !== 0 && p.fsuid !== ino.uid && !this.permission(p, ino, 2)) fail(E.EACCES);
    }
    if (ino.fs.readonly) fail(E.EROFS);
    if (at) ino.atime = at;
    if (mt) ino.mtime = mt;
    if (setAny) ino.ctime = now;
    return 0;
  };
  P.truncateInode = function (p, ino, len) {
    if (isDir(ino.mode)) fail(E.EISDIR);
    if (!isReg(ino.mode)) fail(E.EINVAL);
    if (len < 0) fail(E.EINVAL);
    if (ino.gen) return 0;
    if (ino.fs.sizeLimit && len - ino.size + ino.fs.used > ino.fs.sizeLimit) fail(E.EFBIG);
    ino.truncate(len);
    return 0;
  };
  P.sys_truncate64 = function (p, pathPtr, lo, hi) {
    const ino = this.vfs.resolve(p, p.cwd, p.str(pathPtr), true);
    if (!this.permission(p, ino, 2)) fail(E.EACCES);
    if (ino.fs.readonly) fail(E.EROFS);
    return this.truncateInode(p, ino, (lo >>> 0) + hi * 4294967296);
  };
  P.sys_ftruncate64 = function (p, fd, lo, hi) {
    const f = p.getFile(fd);
    if (!f.writable) fail(E.EINVAL);
    return this.truncateInode(p, f.inode, (lo >>> 0) + hi * 4294967296);
  };
  P.sys_fallocate = function (p, fd, mode, olo, ohi, llo, lhi) {
    const f = p.getFile(fd);
    if (!isReg(f.inode.mode)) fail(E.ENODEV);
    const end = (olo >>> 0) + ohi * 4294967296 + (llo >>> 0) + lhi * 4294967296;
    if (!(mode & 1) && end > f.inode.size) f.inode.truncate(end);
    return 0;
  };
  P.sys_umask = function (p, mask) { const o = p.umask; p.umask = mask & 0o777; return o; };

  // ---- descriptors ---------------------------------------------------------------------
  P.sys_dup = function (p, fd) {
    const f = p.getFile(fd);
    f.refs++;
    return this.newFd(p, f, false);
  };
  P.sys_dup3 = function (p, oldfd, newfd, flags) {
    const f = p.getFile(oldfd);
    if (oldfd === newfd) fail(E.EINVAL);
    if (newfd < 0 || newfd >= p.rlimit(7)[0]) fail(E.EBADF);
    f.refs++;
    if (p.fds.has(newfd)) this.closeFd(p, newfd);
    p.fds.set(newfd, { file: f, cloexec: !!(flags & O.CLOEXEC) });
    return newfd;
  };
  P.sys_fcntl64 = function (p, fd, cmd, arg) {
    const ent = p.fds.get(fd);
    if (!ent) fail(E.EBADF);
    const f = ent.file;
    switch (cmd) {
      case 0: case 1030: {   // F_DUPFD, F_DUPFD_CLOEXEC
        if (arg < 0 || arg >= p.rlimit(7)[0]) fail(E.EINVAL);
        f.refs++;
        return this.newFd(p, f, cmd === 1030, arg);
      }
      case 1: return ent.cloexec ? 1 : 0;
      case 2: ent.cloexec = !!(arg & 1); return 0;
      case 3: return f.flags | O.LARGEFILE;
      case 4: {
        const mask = O.APPEND | O.NONBLOCK | O.ASYNC | O.DIRECT | O.NOATIME;
        f.flags = (f.flags & ~mask) | (arg & mask);
        return 0;
      }
      case 5: case 12: case 36: {  // F_GETLK
        p.w16(arg >>> 0, 2);       // l_type = F_UNLCK
        return 0;
      }
      case 6: case 7: case 13: case 14: case 37: case 38: return 0;
      case 8: case 9: case 10: case 11: case 15: case 16: return 0;
      case 1024: case 1025: case 1026: return 0;
      case 1031: return Math.max(arg, 4096);
      case 1032: return f.pipe ? f.pipe.cap : fail(E.EBADF);
      case 1033: case 1034: fail(E.EINVAL);
    }
    fail(E.EINVAL);
  };
  P.sys_flock = function (p, fd) { p.getFile(fd); return 0; };
  P.sys_sync = function () { return 0; };
  P.sys_syncfs = function (p, fd) { p.getFile(fd); return 0; };
  P.sys_fsync = function (p, fd) { p.getFile(fd); return 0; };
  P.sys_fdatasync = function (p, fd) { p.getFile(fd); return 0; };
  P.sys_fadvise64_64 = function (p, fd) { p.getFile(fd); return 0; };
  P.sys_readahead = function (p, fd) { p.getFile(fd); return 0; };
  P.sys_sync_file_range = function (p, fd) { p.getFile(fd); return 0; };

  P.sys_pipe2 = function (p, fdsPtr, flags) {
    const pipe = new Pipe();
    const ino = new Inode(this.pipefs, S.IFIFO | 0o600, p.fsuid, p.fsgid);
    const r = new OpenFile(ino, O.RDONLY | (flags & O.NONBLOCK), `pipe:[${ino.ino}]`, pipeOps);
    const w = new OpenFile(ino, O.WRONLY | (flags & O.NONBLOCK), `pipe:[${ino.ino}]`, pipeOps);
    r.pipe = w.pipe = pipe;
    pipe.readers = 1; pipe.writers = 1;
    const rfd = this.newFd(p, r, flags & O.CLOEXEC);
    let wfd;
    try { wfd = this.newFd(p, w, flags & O.CLOEXEC); }
    catch (e) { this.closeFd(p, rfd); throw e; }
    p.wi32(fdsPtr >>> 0, rfd);
    p.wi32((fdsPtr >>> 0) + 4, wfd);
    return 0;
  };

  P.sys_ioctl = function (p, fd, req, arg) {
    const ent = p.fds.get(fd);
    if (!ent) fail(E.EBADF);
    req >>>= 0; arg >>>= 0;
    if (req === 0x5451) { ent.cloexec = true; return 0; }     // FIOCLEX
    if (req === 0x5450) { ent.cloexec = false; return 0; }    // FIONCLEX
    const f = ent.file;
    if (req === 0x5421 && !f.ops.ioctl) { if (p.u32(arg)) f.flags |= O.NONBLOCK; else f.flags &= ~O.NONBLOCK; return 0; }
    return f.ops.ioctl(this, p, f, req, arg);
  };

  // ---- poll / select ------------------------------------------------------------------------
  P.readTimeout = function (p, ts) {
    if (!ts) return -1;
    const sec = p.i64(ts), nsec = p.u32(ts + 8);
    if (sec < 0 || nsec >= 1e9) fail(E.EINVAL);
    return sec * 1000 + nsec / 1e6;
  };
  P.sys_ppoll_time64 = function (p, fds, nfds, ts, sigmask, sigsetsize) {
    fds >>>= 0; nfds >>>= 0;
    if (nfds > p.rlimit(7)[0]) fail(E.EINVAL);
    if (!p.sysState) {
      const t = this.readTimeout(p, ts >>> 0);
      p.sysState = { deadline: t < 0 ? null : this.uptimeMs() + t };
      if (sigmask) { p.sysState.saved = p.sigmask; p.sigmask = p.big64(sigmask >>> 0) & ~0x40100n; }
    }
    const st = p.sysState;
    let ready = 0;
    const queues = [];
    for (let i = 0; i < nfds; i++) {
      const a = fds + i * 8;
      const fd = p.i32(a);
      const events = p.u16(a + 4);
      let rev = 0;
      if (fd >= 0) {
        const ent = p.fds.get(fd);
        if (!ent) rev = POLL.NVAL;
        else {
          const r = ent.file.ops.poll(this, p, ent.file);
          rev = r.mask & (events | POLL.ERR | POLL.HUP | POLL.NVAL);
          queues.push(...r.queues);
        }
      }
      p.w16(a + 6, rev);
      if (rev) ready++;
    }
    const left = st.deadline === null ? -1 : st.deadline - this.uptimeMs();
    if (ready || (st.deadline !== null && left <= 0)) {
      if (st.saved !== undefined) p.sigmask = st.saved;
      return ready;
    }
    return this.block(queues, left, true);
  };
  P.sys_pselect6_time64 = function (p, n, rp, wp, ep, ts, sig6) {
    rp >>>= 0; wp >>>= 0; ep >>>= 0;
    if (n < 0 || n > 1024) fail(E.EINVAL);
    if (!p.sysState) {
      const t = this.readTimeout(p, ts >>> 0);
      p.sysState = { deadline: t < 0 ? null : this.uptimeMs() + t };
      if (sig6 && p.u32(sig6 >>> 0)) {
        p.sysState.saved = p.sigmask;
        p.sigmask = p.big64(p.u32(sig6 >>> 0)) & ~0x40100n;
      }
      const words = Math.ceil(n / 32);
      const rd = (ptr) => { const a = []; for (let i = 0; i < words; i++) a.push(ptr ? p.u32(ptr + i * 4) : 0); return a; };
      p.sysState.sets = [rd(rp), rd(wp), rd(ep)];
    }
    const st = p.sysState;
    const [R, W, X] = st.sets;
    const out = [R.map(() => 0), W.map(() => 0), X.map(() => 0)];
    let count = 0;
    const queues = [];
    for (let fd = 0; fd < n; fd++) {
      const w = fd >> 5, b = 1 << (fd & 31);
      const want = ((R[w] & b) ? 1 : 0) | ((W[w] & b) ? 2 : 0) | ((X[w] & b) ? 4 : 0);
      if (!want) continue;
      const ent = p.fds.get(fd);
      if (!ent) fail(E.EBADF);
      const r = ent.file.ops.poll(this, p, ent.file);
      queues.push(...r.queues);
      if ((want & 1) && (r.mask & (POLL.IN | POLL.HUP | POLL.ERR))) { out[0][w] |= b; count++; }
      if ((want & 2) && (r.mask & (POLL.OUT | POLL.ERR))) { out[1][w] |= b; count++; }
      if ((want & 4) && (r.mask & POLL.PRI)) { out[2][w] |= b; count++; }
    }
    const left = st.deadline === null ? -1 : st.deadline - this.uptimeMs();
    if (count || (st.deadline !== null && left <= 0)) {
      [rp, wp, ep].forEach((ptr, k) => { if (ptr) out[k].forEach((v, i) => p.w32(ptr + i * 4, v)); });
      if (st.saved !== undefined) p.sigmask = st.saved;
      return count;
    }
    return this.block(queues, left, true);
  };

  // ---- mount ------------------------------------------------------------------------------
  P.sys_mount = function (p, srcPtr, tgtPtr, typePtr, flags, dataPtr) {
    if (p.euid !== 0) fail(E.EPERM);
    const MS_RDONLY = 1, MS_NOSUID = 2, MS_NODEV = 4, MS_NOEXEC = 8, MS_REMOUNT = 32,
      MS_BIND = 4096, MS_MOVE = 8192, MS_REC = 16384, MS_PRIVATE = 1 << 18, MS_SLAVE = 1 << 19,
      MS_SHARED = 1 << 20, MS_UNBINDABLE = 1 << 17, MS_RELATIME = 1 << 21, MS_NOATIME = 1024;
    const source = srcPtr ? p.str(srcPtr) : '';
    const target = p.str(tgtPtr);
    const fstype = typePtr ? p.str(typePtr) : '';
    const data = dataPtr ? p.str(dataPtr, 0) : '';
    const tino = this.vfs.resolve(p, p.cwd, target, true);
    if (flags & (MS_PRIVATE | MS_SLAVE | MS_SHARED | MS_UNBINDABLE)) return 0;
    const optstr = (extra) => {
      const o = [(flags & MS_RDONLY) ? 'ro' : 'rw'];
      if (flags & MS_NOSUID) o.push('nosuid');
      if (flags & MS_NODEV) o.push('nodev');
      if (flags & MS_NOEXEC) o.push('noexec');
      // the kernel applies relatime unless noatime/strictatime is requested
      if (flags & MS_NOATIME) o.push('noatime'); else if (!(flags & (1 << 24))) o.push('relatime');
      if (extra) o.push(extra);
      return o.join(',');
    };
    if (flags & MS_REMOUNT) {
      const m = tino.mount;
      if (!m) fail(E.EINVAL);
      this.applyFsOptions(m.fs, data);
      m.fs.readonly = !!(flags & MS_RDONLY);
      m.fs.nosuid = !!(flags & MS_NOSUID); m.fs.nodev = !!(flags & MS_NODEV); m.fs.noexec = !!(flags & MS_NOEXEC);
      // a remount without atime flags keeps the mount's existing atime mode
      const hadRel = (m.opts || '').split(',').includes('relatime');
      let o = optstr(this.fsOptString(m.fs)).split(',');
      if (!(flags & MS_NOATIME) && !hadRel) o = o.filter(x => x !== 'relatime');
      m.opts = o.join(',');
      return 0;
    }
    if (!isDir(tino.mode)) fail(E.ENOTDIR);
    if (flags & MS_MOVE) {
      const sino = this.vfs.resolve(p, p.cwd, source, true);
      const m = sino.mount;
      if (!m || !m.mountpoint) fail(E.EINVAL);
      m.mountpoint.mountedHere = m.covered || null;
      m.mountpoint = tino;
      m.covered = tino.mountedHere;
      tino.mountedHere = m;
      return 0;
    }
    if (flags & MS_BIND) {
      const sino = this.vfs.resolve(p, p.cwd, source, true);
      const m = this.vfs.mountAt(tino, sino.fs, this.vfs.mounts.find(x => x.fs === sino.fs)?.source || source, sino.fs.type, optstr(''));
      m.root = sino;   // bind of a subtree
      return 0;
    }
    let fs;
    switch (fstype) {
      case 'proc': fs = this.makeProcFs(); break;
      case 'sysfs': fs = this.makeSysFs(); break;
      case 'devtmpfs': fs = this.devtmpfs; break;
      case 'devpts': fs = this.makeDevPts(); break;
      case 'tmpfs': case 'ramfs': {
        fs = this.vfs.newFs(fstype);
        fs.root = new Inode(fs, S.IFDIR | (fstype === 'tmpfs' ? 0o1777 : 0o755));
        if (fstype === 'tmpfs') { fs.sizeLimit = Math.floor(this.memTotalBytes() / 2); fs.magic = 0x01021994; }
        this.applyFsOptions(fs, data);
        break;
      }
      case '': fail(E.EINVAL);
      default: {
        if (!this.knownFsTypes().includes(fstype)) fail(E.ENODEV);
        // a disk filesystem: we have no formatted media
        let bdev;
        try { bdev = this.vfs.resolve(p, p.cwd, source, true); } catch (e) { fail(E.ENOENT); }
        if (!isBlk(bdev.mode)) fail(E.ENOTBLK);
        if (!this.blockDevs.get(bdev.rdev)) fail(E.ENXIO);
        fail(E.EINVAL);
      }
    }
    fs.readonly = !!(flags & MS_RDONLY);
    fs.nosuid = !!(flags & MS_NOSUID); fs.nodev = !!(flags & MS_NODEV); fs.noexec = !!(flags & MS_NOEXEC);
    this.vfs.mountAt(tino, fs, source || fstype, fstype, optstr(this.fsOptString(fs)));
    return 0;
  };
  P.applyFsOptions = function (fs, data) {
    for (const opt of data.split(',')) {
      const [k, v] = opt.split('=');
      if (k === 'size' && v) {
        const total = this.memTotalBytes();
        let n;
        if (v.endsWith('%')) n = Math.floor(total * parseFloat(v) / 100);
        else {
          const m = /^(\d+)([kmgKMG]?)$/.exec(v);
          if (m) n = +m[1] * ({ k: 1024, m: 1048576, g: 1073741824 }[m[2].toLowerCase()] || 1);
        }
        if (n) { fs.sizeLimit = Math.floor(n / 4096) * 4096; fs.sizeExplicit = true; }
      } else if (k === 'nr_inodes' && v) { fs.inodeLimit = parseInt(v, 10); fs.inodesExplicit = true; }
      else if (k === 'mode' && v && fs.root) fs.root.mode = (fs.root.mode & S.IFMT) | parseInt(v, 8);
    }
  };
  P.fsOptString = function (fs) {
    if (fs.type === 'tmpfs' || fs.type === 'rootfs' || fs.type === 'devtmpfs') {
      const parts = [];
      // like shmem_show_options(): only non-default limits are shown
      if (fs.sizeLimit && fs.sizeExplicit) parts.push(`size=${Math.floor(fs.sizeLimit / 1024)}k`);
      if (fs.inodeLimit && fs.inodesExplicit) parts.push(`nr_inodes=${fs.inodeLimit}`);
      if (fs.root && fs.type !== 'rootfs') {
        const mode = fs.root.mode & 0o7777;
        if (mode !== 0o1777) parts.push(`mode=${mode.toString(8).padStart(3, '0')}`);
      }
      return parts.join(',');
    }
    if (fs.type === 'devpts') return 'gid=5,mode=620,ptmxmode=000';
    return '';
  };
  P.knownFsTypes = function () {
    return ['ext2', 'ext3', 'ext4', 'vfat', 'msdos', 'iso9660', 'squashfs', 'ntfs', 'fuseblk', 'btrfs', 'xfs'];
  };
  P.sys_umount2 = function (p, tgtPtr, flags) {
    if (p.euid !== 0) fail(E.EPERM);
    const ino = this.vfs.resolve(p, p.cwd, p.str(tgtPtr), !(flags & 8));
    const m = ino.mount;
    if (!m || !m.mountpoint) fail(E.EINVAL);
    if (!(flags & 2)) {   // MNT_DETACH skips the busy check
      for (const q of this.procs.values()) {
        if (q.state === 'Z') continue;
        if (q.cwd && q.cwd.fs === m.fs && q.cwd !== m.mountpoint) fail(E.EBUSY);
        for (const ent of q.fds.values()) if (ent.file.inode && ent.file.inode.fs === m.fs) fail(E.EBUSY);
      }
    }
    this.vfs.umount(m);
    return 0;
  };
  P.sys_pivot_root = function () { return -E.EINVAL; };
}

class FifoWait extends Error {
  constructor(queue) { super('fifo'); this.queue = queue; }
}
