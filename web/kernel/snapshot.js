// System snapshots: the whole machine in one file.
//
// A snapshot is the kernel's object graph (processes, files, mounts, ttys,
// pipes, sockets, network devices, routes, ...) plus each process's wasm
// linear memory and stack pointer. Snapshots are taken between scheduler
// slices, when every process is either not started or unwound at a
// system call boundary (Asyncify), so a process restores the way fork()
// builds a child: a new instance of the same module with the saved memory.
//
// What is not saved, and is rebuilt instead:
//   - /proc and /sys (their files are closures over the kernel); open files
//     and directories in them are found again by path
//   - host timer handles: every timer keeps its deadline (on the kernel's
//     uptime clock) and is re-armed
//   - host-side objects: the console callback, NIC links, compiled modules
//
// Versioning: meta.format is the container format; meta.schema fingerprints
// the kernel code that wrote it (a hash of the saved classes' and shared
// tables' source). Restoring needs both to match this build, since the
// object graph is only meaningful to the code that made it; anything else
// is rejected before the running system is touched.
//
// File: "NANITE-SNAPSHOT\n", then gzip of
//   u32 json length | json | u32 blob count | (u32 length | bytes)...
// (little-endian). The JSON holds { meta, recs }: recs[0] is the kernel;
// objects refer to each other as {$r: id} and to byte buffers as blobs, so
// shared objects and aliased views survive the round trip.
import * as filesMod from './files.js';
import * as pipeMod from './pipe.js';
import * as ttyMod from './tty.js';
import * as sysFsMod from './sys_fs.js';
import * as netMod from './net.js';
import * as netutilMod from './netutil.js';
import { createKernel } from './index.js';      // also installs every Kernel method
import { Kernel, moduleSource } from './kernel.js';
import { VFS, FileSystem, Inode, Mount } from './vfs.js';
import { Process, MM } from './process.js';
import { OpenFile, BlockDev } from './files.js';
import { Pipe } from './pipe.js';
import { Tty } from './tty.js';
import { WaitQueue, Block, hide } from './sched.js';
import { NetDev, Sock } from './inet.js';
import { ByteQ } from './netutil.js';
import { S } from './constants.js';

export const SNAPSHOT_FORMAT = 2;
const MAGIC = new TextEncoder().encode('NANITE-SNAPSHOT\n');

const CLASSES = { Kernel, VFS, FileSystem, Inode, Mount, Process, MM, OpenFile, BlockDev, Pipe, Tty, WaitQueue, Block, NetDev, Sock, ByteQ };
const classOf = new Map(Object.entries(CLASSES).map(([n, c]) => [c.prototype, n]));

// Shared constants (ops tables, MAC constants, ...) are saved by name.
const STATIC = new Map();
const staticName = new Map();
for (const [mod, ns] of Object.entries({ files: filesMod, pipe: pipeMod, tty: ttyMod, sys_fs: sysFsMod, net: netMod, netutil: netutilMod })) {
  for (const [name, v] of Object.entries(ns)) {
    if (v === null || (typeof v !== 'object' && typeof v !== 'function') || classOf.has(v.prototype)) continue;
    STATIC.set(`${mod}.${name}`, v);
    if (!staticName.has(v)) staticName.set(v, `${mod}.${name}`);
  }
}

// Properties that are host state, caches or derived, per class.
const SKIP = {
  Kernel: new Set(['opts', 'setTimeout', 'onHalt', 'handlers', 'current', 'scheduled', 'netPending', 'bootPerf', 'termRows', 'termCols']),
  Process: new Set(['instance', 'exports', 'memory', 'module', '_buf', '_u8', '_dv', 'waitTimer', 'rewinding', 'unwindReason']),
  MM: new Set(['memory']),
  Inode: new Set(['wasmModule', 'wasmData', 'wasmSize']),
  Tty: new Set(['out']),
  NetDev: new Set(['link']),
};

// The schema fingerprint of this build.
let schemaPromise = null;
export function snapshotSchema() {
  return schemaPromise ||= (async () => {
    const src = (v) => {
      if (typeof v === 'function') return v.toString();
      if (ArrayBuffer.isView(v)) return Array.from(v).join(',');
      if (v && typeof v === 'object') return Object.keys(v).sort().map(key => `${key}:${src(v[key])}`).join(';');
      return String(v);
    };
    const parts = [`format ${SNAPSHOT_FORMAT}`, createKernel.toString()];
    for (const [name, c] of Object.entries(CLASSES)) {
      parts.push(`class ${name}`, c.toString());
      for (const key of Object.getOwnPropertyNames(c.prototype).sort()) {
        const d = Object.getOwnPropertyDescriptor(c.prototype, key);
        parts.push(`${key}=${src(d.value)}${d.get ? src(d.get) : ''}${d.set ? src(d.set) : ''}`);
      }
    }
    for (const name of [...STATIC.keys()].sort()) parts.push(`${name}=${src(STATIC.get(name))}`);
    const h = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(parts.join('\n'))));
    return Array.from(h.subarray(0, 8), b => b.toString(16).padStart(2, '0')).join('');
  })();
}

export class SnapshotError extends Error {}

// ---- saving --------------------------------------------------------------------------------
class Writer {
  constructor(k) { this.k = k; this.ids = new Map(); this.recs = []; this.bufs = new Map(); this.blobs = []; }
  buf(ab) {
    let i = this.bufs.get(ab);
    if (i === undefined) {
      i = this.blobs.length;
      this.bufs.set(ab, i);
      this.blobs.push(new Uint8Array(ab).slice());     // copy now: processes keep running
    }
    return i;
  }
  enc(v, path) {
    switch (typeof v) {
      case 'number': return Number.isFinite(v) && !Object.is(v, -0) ? v : { $n: Object.is(v, -0) ? '-0' : String(v) };
      case 'string': case 'boolean': return v;
      case 'undefined': return { $u: 1 };
      case 'bigint': return { $big: v.toString() };
      case 'symbol': throw new Error(`snapshot: cannot save a symbol at ${path}`);
    }
    if (v === null) return null;
    const sn = staticName.get(v);
    if (sn) return { $s: sn };
    if (ArrayBuffer.isView(v)) {
      if (v instanceof DataView) throw new Error(`snapshot: cannot save a DataView at ${path}`);
      return { $ta: v.constructor.name, b: this.buf(v.buffer), o: v.byteOffset, l: v.length };
    }
    if (v instanceof ArrayBuffer) return { $ab: this.buf(v) };
    if (typeof v === 'function') throw new Error(`snapshot: cannot save a function at ${path}`);
    let id = this.ids.get(v);
    if (id !== undefined) return { $r: id };
    id = this.recs.length;
    this.ids.set(v, id);
    this.recs.push(null);
    this.recs[id] = this.record(v, path);
    return { $r: id };
  }
  props(v, skip, path, cls) {
    const o = {};
    for (const key of Object.keys(v)) {
      if (skip && skip.has(key)) continue;
      const x = v[key];
      if (cls === 'Kernel' && typeof x === 'function') continue;   // host callbacks set up by createKernel
      o[key] = this.enc(x, `${path}.${key}`);
    }
    return o;
  }
  record(v, path) {
    if (Array.isArray(v)) return { a: v.map((x, i) => this.enc(x, `${path}[${i}]`)) };
    if (v instanceof Map) return { m: [...v].map(([a, b], i) => [this.enc(a, `${path}<k${i}>`), this.enc(b, `${path}<${i}>`)]) };
    if (v instanceof Set) return { set: [...v].map((x, i) => this.enc(x, `${path}{${i}}`)) };
    const proto = Object.getPrototypeOf(v);
    if (proto === Object.prototype || proto === null) return { o: this.props(v, null, path) };
    const cls = classOf.get(proto);
    if (!cls) throw new Error(`snapshot: cannot save a ${proto?.constructor?.name || 'object'} at ${path}`);
    if (cls === 'FileSystem' && v.synthetic) {
      return { c: '$synthfs', p: { kind: v.synthetic, dev: v.dev, readonly: !!v.readonly, nosuid: !!v.nosuid, nodev: !!v.nodev, noexec: !!v.noexec } };
    }
    if (cls === 'Inode' && v.fs && v.fs.synthetic) {
      return { c: '$synthino', p: {
        fs: this.enc(v.fs, `${path}.fs`), path: this.synthPath(v),
        mount: this.enc(v.mount || null, `${path}.mount`), mountedHere: this.enc(v.mountedHere || null, `${path}.mountedHere`),
      } };
    }
    const p = this.props(v, SKIP[cls], path, cls);
    if (cls === 'Process' && v.memory) {
      const code = moduleSource.get(v.module);
      if (!code) throw new Error(`snapshot: no source for the module of pid ${v.pid} (${v.comm})`);
      p.$mem = this.enc(new Uint8Array(v.memory.buffer), `${path}.$mem`);
      p.$sp = v.exports.__stack_pointer.value;
      p.$code = this.enc(code, `${path}.$code`);
    }
    return { c: cls, p };
  }
  // Where a /proc or /sys inode is, as names from its filesystem's root.
  synthPath(ino) {
    const root = ino.fs.root;
    if (ino === root) return [];
    const queue = [[root, []]];
    let seen = 0;
    while (queue.length && seen < 50000) {
      const [dir, path] = queue.shift();
      if (path.length > 6) continue;
      let list;
      try { list = dir.dyn ? dir.dyn.list() : [...dir.entries]; } catch { continue; }
      for (const [name, child] of list) {
        seen++;
        if (child === ino) return [...path, name];
        if (child && child.mode !== undefined && (child.mode & S.IFMT) === S.IFDIR && name !== 'self' && name !== 'thread-self') queue.push([child, [...path, name]]);
      }
    }
    return null;
  }
}

async function gzip(chunks) {
  const cs = new CompressionStream('gzip');
  const out = new Response(cs.readable).arrayBuffer();
  const w = cs.writable.getWriter();
  for (const c of chunks) await w.write(c);
  await w.close();
  return new Uint8Array(await out);
}
async function gunzip(bytes) {
  const ds = new DecompressionStream('gzip');
  const out = new Response(ds.readable).arrayBuffer();
  const w = ds.writable.getWriter();
  w.write(bytes).catch(() => {});
  w.close().catch(() => {});
  return new Uint8Array(await out);
}
const u32 = (n) => { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, n, true); return b; };

// Snapshot a kernel. Call it from the host between scheduler slices (any
// message or timer handler is), never from inside a system call.
export async function saveSnapshot(k, extraMeta = {}) {
  if (k.current) throw new Error('snapshot: a process is running');
  const w = new Writer(k);
  w.enc(k, 'kernel');
  const meta = {
    format: SNAPSHOT_FORMAT, schema: await snapshotSchema(), created: new Date(k.realtimeMs()).toISOString(), uptimeMs: k.uptimeMs(),
    hostname: k.hostname, release: k.uts?.release, nics: k.ifaces.filter(d => !d.loopback).map(d => ({ name: d.name, mac: netutilMod.macStr(d.mac) })),
    ...extraMeta,
  };
  const json = new TextEncoder().encode(JSON.stringify({ meta, recs: w.recs }));
  const chunks = [u32(json.length), json, u32(w.blobs.length)];
  for (const b of w.blobs) chunks.push(u32(b.length), b);
  const body = await gzip(chunks);
  const file = new Uint8Array(MAGIC.length + body.length);
  file.set(MAGIC); file.set(body, MAGIC.length);
  return file;
}

// ---- loading --------------------------------------------------------------------------------
// Read and check a snapshot file without touching any kernel. Throws a
// SnapshotError that says why a file cannot be loaded.
export async function readSnapshot(file) {
  if (!(file instanceof Uint8Array)) file = new Uint8Array(file);
  if (file.length < MAGIC.length || MAGIC.some((b, i) => file[i] !== b)) throw new SnapshotError('not a NaNite save state');
  let body;
  try { body = await gunzip(file.subarray(MAGIC.length)); } catch { throw new SnapshotError('the save state is damaged (bad compressed data)'); }
  const damaged = () => new SnapshotError('the save state is damaged (truncated or malformed)');
  const dv = new DataView(body.buffer, body.byteOffset, body.byteLength);
  let off = 0;
  const need = (n) => { if (off + n > body.length) throw damaged(); };
  need(4);
  const jlen = dv.getUint32(off, true); off += 4;
  need(jlen);
  let meta, recs;
  try { ({ meta, recs } = JSON.parse(new TextDecoder().decode(body.subarray(off, off + jlen)))); } catch { throw damaged(); }
  off += jlen;
  if (!meta || typeof meta.format !== 'number' || !Array.isArray(recs)) throw damaged();
  if (meta.format !== SNAPSHOT_FORMAT) {
    throw new SnapshotError(`save state format ${meta.format} is not supported (this NaNite reads format ${SNAPSHOT_FORMAT})`);
  }
  const schema = await snapshotSchema();
  if (meta.schema !== schema) {
    throw new SnapshotError(`this save state was made by a different NaNite version (${meta.schema || 'unknown'}; this is ${schema}) and cannot be loaded`);
  }
  need(4);
  const n = dv.getUint32(off, true); off += 4;
  const blobs = [];
  for (let i = 0; i < n; i++) {
    need(4);
    const len = dv.getUint32(off, true); off += 4;
    need(len);
    blobs.push(body.slice(off, off + len).buffer);
    off += len;
  }
  if (off !== body.length) throw damaged();
  validate(recs, blobs.length);
  return { meta, recs, blobs };
}

// Every record and reference must make sense before restoring starts.
function validate(recs, nblobs) {
  const bad = (why) => { throw new SnapshotError(`the save state is damaged (${why})`); };
  const val = (v) => {
    if (v === null || typeof v !== 'object') return;
    if (Array.isArray(v)) bad('stray array');
    if ('$r' in v) { if (!Number.isInteger(v.$r) || v.$r < 0 || v.$r >= recs.length) bad('bad reference'); }
    else if ('$s' in v) { if (!STATIC.has(v.$s)) bad(`unknown constant ${v.$s}`); }
    else if ('$ta' in v) { if (!/^(Ui|I)nt(8|16|32)(Clamped)?Array$|^Float(32|64)Array$|^Big(Ui|I)nt64Array$/.test(v.$ta) || !(v.b >= 0 && v.b < nblobs)) bad('bad buffer'); }
    else if ('$ab' in v) { if (!(v.$ab >= 0 && v.$ab < nblobs)) bad('bad buffer'); }
    else if (!('$big' in v || '$u' in v || '$n' in v)) bad('bad value');
  };
  if (!recs.length || recs[0].c !== 'Kernel') bad('no kernel');
  for (const r of recs) {
    if (!r || typeof r !== 'object') bad('bad record');
    if (r.a) r.a.forEach(val);
    else if (r.m) r.m.forEach(([a, b]) => { val(a); val(b); });
    else if (r.set) r.set.forEach(val);
    else if (r.o) Object.values(r.o).forEach(val);
    else if (r.c && (CLASSES[r.c] || r.c === '$synthfs' || r.c === '$synthino') && r.p && typeof r.p === 'object') {
      for (const [key, v] of Object.entries(r.p)) if (key !== 'path' && key !== 'kind') val(v);
    } else bad(`unknown record ${r.c}`);
  }
}

// Restore a snapshot into a kernel made by createKernel() that has not
// booted. NICs the host attached beforehand are matched by name and keep
// their links. Returns the snapshot's meta.
export async function restoreSnapshot(k, snap) {
  if (!snap.recs) snap = await readSnapshot(snap);
  const { meta, recs, blobs } = snap;
  const hostDevs = new Map(k.ifaces.filter(d => d.link).map(d => [d.name, d]));
  const hostCarrier = new Map([...hostDevs].map(([n, d]) => [n, d.carrier]));
  const objs = new Array(recs.length);

  // 1. empty objects, so references can be resolved in any order
  recs.forEach((r, i) => {
    if (r.a) objs[i] = [];
    else if (r.m) objs[i] = new Map();
    else if (r.set) objs[i] = new Set();
    else if (r.o) objs[i] = {};
    else if (i === 0) objs[i] = k;
    else if (r.c === '$synthfs') objs[i] = Object.create(FileSystem.prototype);
    else if (r.c === '$synthino') objs[i] = Object.create(Inode.prototype);
    else if (r.c === 'NetDev' && hostDevs.has(r.p.name)) { objs[i] = hostDevs.get(r.p.name); hostDevs.delete(r.p.name); }
    else if (CLASSES[r.c]) objs[i] = Object.create(CLASSES[r.c].prototype);
    else throw new Error(`snapshot: unknown class ${r.c}`);
  });
  const dec = (v) => {
    if (v === null || typeof v !== 'object') return v;
    if ('$r' in v) return objs[v.$r];
    if ('$s' in v) { if (!STATIC.has(v.$s)) throw new Error(`snapshot: unknown constant ${v.$s}`); return STATIC.get(v.$s); }
    if ('$ta' in v) return new globalThis[v.$ta](blobs[v.b], v.o, v.l);
    if ('$ab' in v) return blobs[v.$ab];
    if ('$big' in v) return BigInt(v.$big);
    if ('$u' in v) return undefined;
    if ('$n' in v) return v.$n === '-0' ? -0 : Number(v.$n);
    throw new Error('snapshot: bad value');
  };

  // 2. contents
  const procs = [], synthFs = [], synthIno = [], ttys = [], socks = [], devs = [];
  recs.forEach((r, i) => {
    const o = objs[i];
    if (r.a) { for (const x of r.a) o.push(dec(x)); return; }
    if (r.m) { for (const [a, b] of r.m) o.set(dec(a), dec(b)); return; }
    if (r.set) { for (const x of r.set) o.add(dec(x)); return; }
    if (r.o) { for (const [key, x] of Object.entries(r.o)) o[key] = dec(x); return; }
    if (r.c === '$synthfs') { synthFs.push([o, r.p]); return; }
    if (r.c === '$synthino') { synthIno.push([o, r.p]); return; }
    for (const [key, x] of Object.entries(r.p)) if (key[0] !== '$') o[key] = dec(x);
    if (r.c === 'Process') procs.push([o, r.p]);
    else if (r.c === 'Tty') ttys.push(o);
    else if (r.c === 'Sock') socks.push(o);
    else if (r.c === 'NetDev') devs.push(o);
  });

  // 3. the clock: uptime carries on from the snapshot; wall time is the host's
  const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
  k.bootPerf = now - meta.uptimeMs;
  k.current = null; k.scheduled = false; k.netPending = false;

  // 4. /proc and /sys: build them again, then find their open inodes by path
  for (const [fs, p] of synthFs) {
    if (p.kind === 'proc') k.makeProcFs(fs); else k.makeSysFs(fs);
    Object.assign(fs, { dev: p.dev, readonly: p.readonly, nosuid: p.nosuid, nodev: p.nodev, noexec: p.noexec });
  }
  const replace = new Map();
  for (const [shell, p] of synthIno) {
    const fs = dec(p.fs);
    let ino = fs.root;
    try {
      if (!p.path) throw 0;
      for (const name of p.path) { ino = k.vfs.dirLookup(ino, name); if (!ino) throw 0; }
    } catch {
      ino = new Inode(fs, S.IFREG | 0o444);          // gone: an empty file
      ino.gen = () => '';
    }
    const mount = dec(p.mount), mountedHere = dec(p.mountedHere);
    if (mount) ino.mount = mount;
    if (mountedHere) ino.mountedHere = mountedHere;
    replace.set(shell, ino);
  }
  if (replace.size) {
    const swap = (x) => replace.get(x) ?? x;
    for (const o of objs) {
      if (Array.isArray(o)) { for (let i = 0; i < o.length; i++) o[i] = swap(o[i]); }
      else if (o instanceof Map) { for (const [a, b] of [...o]) { if (replace.has(a)) o.delete(a); o.set(swap(a), swap(b)); } }
      else if (o instanceof Set) { for (const x of [...o]) if (replace.has(x)) { o.delete(x); o.add(swap(x)); } }
      else if (o && !replace.has(o)) for (const key of Object.keys(o)) { const x = o[key]; if (replace.has(x)) o[key] = replace.get(x); }
    }
  }

  // 5. processes: a new instance of the same module with the saved memory
  const compiled = new Map();
  const keyOf = (b) => b.buffer;
  for (const [p, r] of procs) {
    if (!r.$code) continue;
    const code = dec(r.$code);
    let entry = compiled.get(keyOf(code));
    if (!entry) { entry = []; compiled.set(keyOf(code), entry); }
    let hit = entry.find(e => e.off === code.byteOffset && e.len === code.length);
    if (!hit) { hit = { off: code.byteOffset, len: code.length, code, module: await WebAssembly.compile(code) }; entry.push(hit); moduleSource.set(hit.module, code); }
    const mem = dec(r.$mem);
    const inst = k.makeInstance(p, hit.module);
    p.module = hit.module; p.instance = inst; p.exports = inst.exports; p.memory = inst.exports.memory;
    const grow = mem.length - p.memory.buffer.byteLength;
    if (grow > 0) p.memory.grow(Math.ceil(grow / 65536));
    new Uint8Array(p.memory.buffer).set(mem);
    p.exports.__stack_pointer.value = r.$sp;
    p._buf = null;
    p.rewinding = false; p.unwindReason = null;
    if (p.mm) p.mm.memory = p.memory;
  }
  // later exec()s of the same binaries reuse those compiled modules
  for (const o of objs) {
    if (!(o instanceof Inode) || !o.data || !o.size) continue;
    for (const hit of compiled.get(o.data.buffer) || []) {
      if (hit.off === o.data.byteOffset && hit.len === o.size) { o.wasmModule = hit.module; o.wasmData = o.data; o.wasmSize = o.size; }
    }
  }

  // 6. host-side objects and timers
  for (const t of ttys) t.out = (b) => k.vtOut(t.index, b);
  for (const d of devs) {
    if (!d.link) { d.link = null; d.carrier = false; }
    else d.carrier = hostCarrier.get(d.name) ?? d.carrier;
    d.updateRunning();
  }
  for (const d of hostDevs.values()) d.flags = 0;     // host NICs the snapshot did not have stay down
  const left = (due) => Math.max(0, due - k.uptimeMs());
  for (const p of k.procs.values()) {
    if (p.waitDeadline != null && p.state === 'S') k.armSleepTimer(p, left(p.waitDeadline));
    if (p.itimer) k.armItimer(p, left(p.itimer.deadline), p.itimer.interval);
  }
  for (const s of socks) {
    if (s.kind !== 'tcp') continue;
    hide(s, 'timers', {});
    const due = s.timerDue || {};
    s.timerDue = {};
    for (const [name, at] of Object.entries(due)) k.tcpTimer(s, name, left(at));
  }
  for (const n of k.neigh) if (n.due != null) k.neighArm(n, left(n.due));
  for (const [key, q] of k.frags) k.fragArm(key, q, left(q.due ?? 0));

  k.flushOutput?.();
  if (k.netQ.length) k.netRaise();
  if (k.runq.length) k.schedule();
  return meta;
}

// The console output kept for redrawing the screen after a restore.
export function screenReplay(k) {
  const out = new Uint8Array(k.screenTailBytes || 0);
  let o = 0;
  for (const c of k.screenTail || []) { out.set(c, o); o += c.length; }
  return out;
}
