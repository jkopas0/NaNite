// In-memory virtual filesystem: inodes, filesystems, mounts and path walk.
import { E, S, DT } from './constants.js';

export class KError extends Error {
  constructor(errno) { super('errno ' + errno); this.errno = errno; }
}
export function fail(errno) { throw new KError(errno); }

export function nowTs() {
  const ms = Date.now();
  return { sec: Math.floor(ms / 1000), nsec: Math.floor((ms % 1000) * 1e6) };
}

export const isDir = (m) => (m & S.IFMT) === S.IFDIR;
export const isReg = (m) => (m & S.IFMT) === S.IFREG;
export const isLnk = (m) => (m & S.IFMT) === S.IFLNK;
export const isChr = (m) => (m & S.IFMT) === S.IFCHR;
export const isBlk = (m) => (m & S.IFMT) === S.IFBLK;
export const isFifo = (m) => (m & S.IFMT) === S.IFIFO;
export const isSock = (m) => (m & S.IFMT) === S.IFSOCK;

export function dtype(mode) {
  switch (mode & S.IFMT) {
    case S.IFDIR: return DT.DIR; case S.IFREG: return DT.REG;
    case S.IFLNK: return DT.LNK; case S.IFCHR: return DT.CHR;
    case S.IFBLK: return DT.BLK; case S.IFIFO: return DT.FIFO;
    case S.IFSOCK: return DT.SOCK;
  }
  return DT.UNKNOWN;
}

// kernel-internal device numbers (like the kernel's MKDEV: 12-bit major, 20-bit minor)
export const makedev = (maj, min) => maj * 0x100000 + min;
export const major = (d) => Math.floor(d / 0x100000);
export const minor = (d) => d % 0x100000;
// userspace (new_encode_dev) <-> internal
export const decodeUserDev = (u) => makedev((u >>> 8) & 0xfff, (u & 0xff) | ((u >>> 12) & 0xfff00));

export class FileSystem {
  constructor(type, devMinor, opts = {}) {
    this.type = type;
    this.dev = makedev(0, devMinor);
    this.nextIno = 1;
    this.magic = opts.magic || 0x858458f6;     // RAMFS_MAGIC
    this.blockSize = 4096;
    this.sizeLimit = opts.sizeLimit || 0;      // bytes, for statfs
    this.inodeLimit = opts.inodeLimit || 0;
    this.used = 0;                             // bytes of file data
    this.inodes = 0;
    this.readonly = false;
    this.root = null;
  }
  allocIno() { this.inodes++; return this.nextIno++; }
}

export class Inode {
  constructor(fs, mode, uid = 0, gid = 0) {
    this.fs = fs;
    this.ino = fs.allocIno();
    this.mode = mode;
    this.uid = uid;
    this.gid = gid;
    this.nlink = 1;
    const t = nowTs();
    this.atime = t; this.mtime = t; this.ctime = t;
    this.rdev = 0;
    this.mountedHere = null;   // Mount covering this directory
    this.mount = null;         // set on the root inode of a mount
    if (isDir(mode)) {
      this.entries = new Map();
      this.parent = null;
      this.name = '';
      this.nlink = 2;
    } else if (isReg(mode)) {
      this.data = new Uint8Array(0);
      this.size = 0;
    } else if (isLnk(mode)) {
      this.target = '';
    }
  }
  get size_() { return this.size; }

  // --- regular file data -------------------------------------------------
  ensureCapacity(n) {
    if (n <= this.data.length) return;
    let cap = Math.max(n, this.data.length * 2, 256);
    const nd = new Uint8Array(cap);
    nd.set(this.data.subarray(0, this.size));
    this.data = nd;
  }
  truncate(n) {
    if (n > this.size) {
      this.ensureCapacity(n);
      this.data.fill(0, this.size, n);
    } else if (n < this.data.length / 4 && this.data.length > 65536) {
      this.data = this.data.slice(0, Math.max(n, 256));
    }
    this.fs.used += n - this.size;
    this.size = n;
    const t = nowTs(); this.mtime = t; this.ctime = t;
  }
  writeAt(pos, bytes) {
    const end = pos + bytes.length;
    if (end > this.size) {
      this.ensureCapacity(end);
      if (pos > this.size) this.data.fill(0, this.size, pos);
      this.fs.used += end - this.size;
      this.size = end;
    }
    this.data.set(bytes, pos);
    const t = nowTs(); this.mtime = t; this.ctime = t;
  }
  readAt(pos, len) {
    if (pos >= this.size) return new Uint8Array(0);
    return this.data.subarray(pos, Math.min(this.size, pos + len));
  }
  setContent(bytes) {
    this.fs.used += bytes.length - (this.size || 0);
    this.data = bytes; this.size = bytes.length;
  }
  contentBytes() { return this.data.subarray(0, this.size); }
}

export class Mount {
  constructor(fs, root, mountpoint, source, fstype, opts) {
    this.fs = fs; this.root = root; this.mountpoint = mountpoint;
    this.source = source; this.fstype = fstype; this.opts = opts;
    root.mount = this;
  }
}

const enc = new TextEncoder();

// ---------------------------------------------------------------------------
export class VFS {
  constructor() {
    this.mounts = [];   // in mount order (for /proc/mounts)
    this.devMinor = 1;
    this.rootMount = null;
  }

  newFs(type, opts) { return new FileSystem(type, opts?.devMinor ?? this.devMinor++, opts); }

  // Create the root filesystem (rootfs, a ramfs instance).
  makeRoot(type = 'rootfs', opts = {}) {
    const fs = this.newFs(type, opts);
    const root = new Inode(fs, S.IFDIR | 0o755);
    root.parent = root;
    fs.root = root;
    this.rootMount = new Mount(fs, root, null, type, type, opts.mntopts || 'rw');
    this.mounts.push(this.rootMount);
    return root;
  }

  mountAt(dirInode, fs, source, fstype, opts) {
    const root = fs.root;
    root.parent = root;
    const m = new Mount(fs, root, dirInode, source, fstype, opts);
    m.covered = dirInode.mountedHere;   // stacked mounts
    dirInode.mountedHere = m;
    this.mounts.push(m);
    return m;
  }

  umount(m) {
    const mp = m.mountpoint;
    if (!mp) fail(E.EINVAL);
    if (this.mounts.some(o => o !== m && o.mountpoint && this.mountOf(o.mountpoint) === m)) fail(E.EBUSY);
    mp.mountedHere = m.covered || null;
    this.mounts.splice(this.mounts.indexOf(m), 1);
  }

  // Mount that contains inode (walking up through parents).
  mountOf(inode) {
    let cur = inode, guard = 0;
    while (!cur.mount && guard++ < 4096) {
      if (!cur.parent || cur.parent === cur) break;
      cur = cur.parent;
    }
    if (cur.mount) return cur.mount;
    // non-directory: find a mount whose fs matches
    return this.mounts.slice().reverse().find(m => m.fs === inode.fs) || this.rootMount;
  }

  // --- directory primitives -------------------------------------------------
  dirLookup(dir, name) {
    if (dir.dyn) return dir.dyn.lookup(name) || null;
    return dir.entries.get(name) || null;
  }
  dirList(dir) {
    if (dir.dyn) return dir.dyn.list();
    return [...dir.entries];
  }
  crossMount(inode) {
    while (inode && inode.mountedHere) inode = inode.mountedHere.root;
    return inode;
  }
  // ".." of dir. The ".." of a mount's root is the ".." of its mountpoint.
  parentOf(proc, dir) {
    for (let guard = 0; guard < 64; guard++) {
      if (dir === proc.root) return dir;
      if (dir.mount) {
        const mp = dir.mount.mountpoint;
        if (!mp) return dir;          // the global root
        dir = mp;
        continue;
      }
      return dir.parent || dir;
    }
    return dir;
  }
  readlink(inode, proc) {
    if (inode.readlinkFn) return inode.readlinkFn(proc);
    return inode.target;
  }

  // Full path of a directory as seen from proc's root (null if deleted).
  pathOf(proc, dir) {
    const parts = [];
    let cur = dir;
    for (let guard = 0; guard < 4096 && cur && cur !== proc.root; guard++) {
      if (cur.mount) {
        const mp = cur.mount.mountpoint;
        if (!mp) break;
        cur = mp;
        continue;
      }
      if (cur.unlinked) return null;
      parts.push(cur.name);
      if (!cur.parent || cur.parent === cur) break;
      cur = cur.parent;
    }
    return '/' + parts.reverse().join('/');
  }

  // --- path resolution -------------------------------------------------------
  // Returns the inode named by path. opts: follow (final symlink), proc (for
  // permission checks + root), checkPerm(dir) callback.
  resolve(proc, base, path, follow = true, depth = 0) {
    const r = this.walk(proc, base, path, follow, false, depth);
    return r.inode;
  }
  // Returns {dir, name, inode(or null), trailingSlash} for the final component.
  resolveParent(proc, base, path) {
    return this.walk(proc, base, path, false, true, 0);
  }

  walk(proc, base, path, follow, wantParent, depth) {
    if (path.length === 0) fail(E.ENOENT);
    if (path.length > 4095) fail(E.ENAMETOOLONG);
    let cur = path[0] === '/' ? proc.root : base;
    const trailingSlash = path.length > 1 && path.endsWith('/');
    let comps = path.split('/').filter(c => c.length > 0);
    let links = depth;
    if (comps.length === 0) {
      // "/" or "///"
      if (wantParent) return { dir: cur, name: '.', inode: cur, trailingSlash: true };
      return { inode: cur };
    }
    for (let i = 0; i < comps.length; i++) {
      const name = comps[i];
      if (name.length > 255) fail(E.ENAMETOOLONG);
      const last = i === comps.length - 1;
      if (!isDir(cur.mode)) fail(E.ENOTDIR);
      if (proc.kernel.permission(proc, cur, 1) === false) fail(E.EACCES);
      if (last && wantParent) {
        let inode = null;
        if (name === '.') inode = cur;
        else if (name === '..') inode = this.parentOf(proc, cur);
        else inode = this.crossMount(this.dirLookup(cur, name));
        return { dir: cur, name, inode, trailingSlash };
      }
      if (name === '.') continue;
      if (name === '..') { cur = this.parentOf(proc, cur); continue; }
      let child = this.dirLookup(cur, name);
      if (!child) fail(E.ENOENT);
      child = this.crossMount(child);
      if (isLnk(child.mode) && (!last || follow || trailingSlash)) {
        if (++links > 40) fail(E.ELOOP);
        const target = this.readlink(child, proc);
        if (target.length === 0) fail(E.ENOENT);
        const tcomps = target.split('/').filter(c => c.length > 0);
        if (target[0] === '/') cur = proc.root;
        comps = [...tcomps, ...comps.slice(i + 1)];
        if (comps.length === 0) {
          // symlink to "/"
          return wantParent ? { dir: cur, name: '.', inode: cur, trailingSlash } : { inode: cur };
        }
        i = -1;
        continue;
      }
      cur = child;
    }
    if (trailingSlash && !isDir(cur.mode)) fail(E.ENOTDIR);
    return { inode: cur };
  }

  // --- mutation (ramfs semantics) --------------------------------------------
  checkWritableFs(dir) { if (dir.fs.readonly) fail(E.EROFS); if (dir.dyn) fail(E.EACCES); }

  create(dir, name, mode, uid, gid, rdev = 0) {
    this.checkWritableFs(dir);
    if (dir.entries.has(name)) fail(E.EEXIST);
    if (dir.fs.inodeLimit && dir.fs.inodes >= dir.fs.inodeLimit) fail(E.ENOSPC);
    const ino = new Inode(dir.fs, mode, uid, gid);
    ino.rdev = rdev;
    if (isDir(mode)) { ino.parent = dir; ino.name = name; dir.nlink++; }
    dir.entries.set(name, ino);
    const t = nowTs(); dir.mtime = t; dir.ctime = t;
    return ino;
  }
  link(dir, name, ino) {
    this.checkWritableFs(dir);
    if (dir.entries.has(name)) fail(E.EEXIST);
    if (isDir(ino.mode)) fail(E.EPERM);
    if (ino.fs !== dir.fs) fail(E.EXDEV);
    dir.entries.set(name, ino);
    ino.nlink++;
    const t = nowTs(); dir.mtime = t; dir.ctime = t; ino.ctime = t;
  }
  unlink(dir, name) {
    this.checkWritableFs(dir);
    const ino = dir.entries.get(name);
    if (!ino) fail(E.ENOENT);
    if (isDir(ino.mode)) fail(E.EISDIR);
    dir.entries.delete(name);
    ino.nlink--;
    if (ino.nlink === 0) { ino.unlinked = true; if (isReg(ino.mode)) ino.fs.used -= ino.size; ino.fs.inodes--; }
    const t = nowTs(); dir.mtime = t; dir.ctime = t; ino.ctime = t;
  }
  rmdir(dir, name) {
    this.checkWritableFs(dir);
    const ino = dir.entries.get(name);
    if (!ino) fail(E.ENOENT);
    if (!isDir(ino.mode)) fail(E.ENOTDIR);
    if (ino.mountedHere || ino.mount) fail(E.EBUSY);
    if (ino.entries.size > 0) fail(E.ENOTEMPTY);
    dir.entries.delete(name);
    dir.nlink--;
    ino.nlink = 0; ino.unlinked = true; ino.fs.inodes--;
    const t = nowTs(); dir.mtime = t; dir.ctime = t;
  }
  isAncestor(a, b) {   // is a an ancestor of (or equal to) b, within one fs
    let cur = b, guard = 0;
    while (cur && guard++ < 4096) {
      if (cur === a) return true;
      if (!cur.parent || cur.parent === cur) return false;
      cur = cur.parent;
    }
    return false;
  }
  rename(odir, oname, ndir, nname) {
    this.checkWritableFs(odir); this.checkWritableFs(ndir);
    const src = odir.entries.get(oname);
    if (!src) fail(E.ENOENT);
    if (odir.fs !== ndir.fs) fail(E.EXDEV);
    const dst = ndir.entries.get(nname);
    if (dst === src) return;
    if (isDir(src.mode)) {
      if (src.mount || src.mountedHere) fail(E.EBUSY);
      if (this.isAncestor(src, ndir)) fail(E.EINVAL);
    }
    if (dst) {
      if (isDir(src.mode)) {
        if (!isDir(dst.mode)) fail(E.ENOTDIR);
        if (dst.entries.size > 0) fail(E.ENOTEMPTY);
        if (dst.mountedHere) fail(E.EBUSY);
        ndir.nlink--; dst.nlink = 0; dst.unlinked = true; dst.fs.inodes--;
      } else {
        if (isDir(dst.mode)) fail(E.EISDIR);
        dst.nlink--;
        if (dst.nlink === 0) { dst.unlinked = true; if (isReg(dst.mode)) dst.fs.used -= dst.size; dst.fs.inodes--; }
      }
      ndir.entries.delete(nname);
    }
    odir.entries.delete(oname);
    ndir.entries.set(nname, src);
    if (isDir(src.mode)) {
      src.parent = ndir; src.name = nname;
      if (odir !== ndir) { odir.nlink--; ndir.nlink++; }
    }
    const t = nowTs();
    odir.mtime = odir.ctime = t; ndir.mtime = ndir.ctime = t; src.ctime = t;
  }

  // --- helpers used when building filesystems from JS -----------------------
  mkdirP(root, path, mode = 0o755) {
    let cur = root;
    for (const c of path.split('/').filter(Boolean)) {
      let n = cur.entries.get(c);
      if (!n) n = this.create(cur, c, S.IFDIR | mode, 0, 0);
      cur = n;
    }
    return cur;
  }
  writeFileAt(root, path, content, mode = 0o644, uid = 0, gid = 0) {
    const parts = path.split('/').filter(Boolean);
    const name = parts.pop();
    const dir = this.mkdirP(root, parts.join('/'));
    let ino = dir.entries.get(name);
    if (!ino) ino = this.create(dir, name, S.IFREG | mode, uid, gid);
    ino.setContent(typeof content === 'string' ? enc.encode(content) : content);
    return ino;
  }

  // Load a "newc" cpio archive (what the kernel does with an initramfs).
  loadCpio(root, data) {
    const dec = new TextDecoder();
    let off = 0;
    const hex = (o) => parseInt(dec.decode(data.subarray(o, o + 8)), 16);
    const hardlinks = new Map();
    while (off + 110 <= data.length) {
      const magic = dec.decode(data.subarray(off, off + 6));
      if (magic !== '070701' && magic !== '070702') {
        // skip zero padding between concatenated archives
        if (data[off] === 0) { off += 4; continue; }
        throw new Error('bad cpio magic at ' + off);
      }
      const ino = hex(off + 6), mode = hex(off + 14), uid = hex(off + 22), gid = hex(off + 30);
      const nlink = hex(off + 38), mtime = hex(off + 46), size = hex(off + 54);
      const rmaj = hex(off + 78), rmin = hex(off + 86), namesize = hex(off + 94);
      const name = dec.decode(data.subarray(off + 110, off + 110 + namesize - 1));
      off = (off + 110 + namesize + 3) & ~3;
      const body = data.subarray(off, off + size);
      off = (off + size + 3) & ~3;
      if (name === 'TRAILER!!!') { hardlinks.clear(); continue; }
      if (name === '.' || name === '') continue;
      const parts = name.split('/').filter(c => c && c !== '.');
      const base = parts.pop();
      const dir = this.mkdirP(root, parts.join('/'));
      const existing = dir.entries.get(base);
      const ts = { sec: mtime, nsec: 0 };
      if (isDir(mode)) {
        const d = existing && isDir(existing.mode) ? existing : this.create(dir, base, mode, uid, gid);
        d.mode = mode; d.uid = uid; d.gid = gid; d.mtime = d.ctime = d.atime = ts;
        continue;
      }
      if (existing) {
        if (isDir(existing.mode)) continue;
        this.unlink(dir, base);
      }
      const key = `${ino}`;
      if (nlink > 1 && !isDir(mode) && hardlinks.has(key)) {
        const target = hardlinks.get(key);
        this.link(dir, base, target);
        if (size > 0) target.setContent(body.slice());
        continue;
      }
      const node = this.create(dir, base, mode, uid, gid, makedev(rmaj, rmin));
      if (isReg(mode)) node.setContent(body.slice());
      else if (isLnk(mode)) node.target = dec.decode(body);
      node.mtime = node.ctime = node.atime = ts;
      if (nlink > 1) hardlinks.set(key, node);
    }
  }
}

// A dynamic directory whose entries are computed on demand (procfs etc).
export function dynDir(fs, mode, list, lookup) {
  const d = new Inode(fs, S.IFDIR | mode);
  d.dyn = {
    list,
    lookup: lookup || ((name) => { for (const [n, i] of list()) if (n === name) return i; return null; }),
  };
  return d;
}
