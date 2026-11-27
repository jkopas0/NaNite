// Kernel assembly and boot.
import { Kernel, moduleSource } from './kernel.js';
import { installFs } from './sys_fs.js';
import { installProc } from './sys_proc.js';
import { installProcfs } from './procfs.js';
import { installNet } from './net.js';
import { Tty } from './tty.js';
import { OpenFile, BlockDev } from './files.js';
import { ttyOps } from './tty.js';
import { Inode, makedev } from './vfs.js';
import { S, O } from './constants.js';
import { WaitQueue } from './sched.js';

installFs(Kernel);
installProc(Kernel);
installProcfs(Kernel);
installNet(Kernel);

export const TC_UTS = {
  sysname: 'Linux',
  release: '6.18.35-tinycore',
  version: '#1 SMP Fri Jun 19 00:05:19 UTC 2026',
  machine: 'i686',
  builder: 'tc@NUC12-Devel',
  compiler: 'gcc (GCC) 15.2.0, GNU ld (GNU Binutils) 2.45.1',
};
export const DEFAULT_CMDLINE = 'BOOT_IMAGE=/boot/vmlinuz initrd=/boot/core.gz loglevel=3';

// opts: { rootfs: Uint8Array (newc cpio), cmdline, write(bytes), memKb, debug }
export function createKernel(opts) {
  const k = new Kernel(opts);
  k.uts = { ...TC_UTS };
  k.cmdline = opts.cmdline || DEFAULT_CMDLINE;
  k.memTotalKb = opts.memKb || 1018876;
  k.bootId = crypto.randomUUID();
  k.klogQ = new WaitQueue();
  k.pipefs = k.vfs.newFs('pipefs', { devMinor: 12 });
  k.sockfs = k.vfs.newFs('sockfs', { devMinor: 7 });
  k.initNet();

  // --- block devices ---
  k.blockDevs = new Map();
  k.zram = new BlockDev('zram0', 0);
  k.blockDevs.set(makedev(252, 0), k.zram);
  for (let i = 0; i < 8; i++) { const d = new BlockDev(`loop${i}`, 0); d.loop = true; k.blockDevs.set(makedev(7, i), d); }
  for (let i = 0; i < 16; i++) k.blockDevs.set(makedev(1, i), new BlockDev(`ram${i}`, 4096 * 1024));

  // --- console / virtual terminals ---
  let outQueue = [];
  const out = (bytes) => { outQueue.push(bytes.slice()); if (outQueue.length > 256) k.flushOutput(); };
  k.flushOutput = () => {
    if (!outQueue.length) return;
    const total = outQueue.reduce((s, b) => s + b.length, 0);
    const all = new Uint8Array(total);
    let o = 0;
    for (const b of outQueue) { all.set(b, o); o += b.length; }
    outQueue = [];
    // keep the last 64 KiB of console output: a restored snapshot replays
    // it to redraw the screen
    k.screenTail.push(all.slice());               // a copy: hosts may transfer `all`
    k.screenTailBytes += all.length;
    while (k.screenTail.length > 1 && k.screenTailBytes - k.screenTail[0].length >= 65536) k.screenTailBytes -= k.screenTail.shift().length;
    opts.write(all);
  };
  k.screenTail = [];
  k.screenTailBytes = 0;
  k.vtOut = (n, b) => { if (n === k.activeVt) out(b); };
  k.vts = new Map();
  k.activeVt = 1;
  k.getVt = (n) => {
    if (n < 1 || n > 63) return null;
    let t = k.vts.get(n);
    if (!t) {
      t = new Tty(k, `tty${n}`, n, (b) => k.vtOut(n, b));
      t.isVt = true;
      t.rows = k.termRows || 25; t.cols = k.termCols || 80;
      k.vts.set(n, t);
    }
    return t;
  };
  k.vtOpenQuery = () => { for (let i = 1; i < 64; i++) if (!k.vts.has(i) || ![...k.procs.values()].some(p => p.ctty === k.vts.get(i))) if (i !== 1) return i; return -1; };
  k.vtStateMask = () => { let m = 1; for (const n of k.vts.keys()) m |= 1 << n; return m & 0xffff; };
  k.switchVt = (n) => { if (k.getVt(n)) k.activeVt = n; };
  k.consoleTty = k.getVt(1);
  k.consoleWrite = (s) => { out(new TextEncoder().encode(s)); k.flushOutput(); };

  // fds 0-2 of init: /dev/console
  const consIno = new Inode(k.vfs.newFs('devtmpfs', { devMinor: 5 }), S.IFCHR | 0o600, 0, 0);
  consIno.rdev = makedev(5, 1);
  k.consoleFile = new OpenFile(consIno, O.RDWR, '/dev/console', ttyOps);
  k.consoleFile.tty = k.consoleTty;
  k.consoleFile.refs = 0;

  // host-facing API
  k.termInput = (bytes) => { k.getVt(k.activeVt).input(bytes); k.flushOutput(); k.schedule(); };
  k.termResize = (rows, cols) => {
    k.termRows = rows; k.termCols = cols;
    for (const t of k.vts.values()) t.resize(rows, cols);
    k.schedule();
  };

  // reserve kernel-thread pids
  k.nextPid = 1;
  return k;
}

// Unpack the initramfs into rootfs.
export function loadRoot(k, rootfs) {
  const root = k.vfs.makeRoot('rootfs');
  root.fs.type = 'rootfs';
  k.vfs.loadCpio(root, rootfs);
  k.vfs.rootMount.opts = 'rw';
}

// Compile executables asynchronously ahead of time (exec() would otherwise
// compile them synchronously on first use).
export async function precompile(k, paths = ['/bin/busybox', '/bin/busybox.suid']) {
  const kp = { root: k.vfs.rootMount.root, kernel: k, fsuid: 0, fsgid: 0, groups: [] };
  for (const path of paths) {
    try {
      const ino = k.vfs.resolve(kp, kp.root, path, true);
      const bytes = ino.contentBytes();
      const m = await WebAssembly.compile(bytes);
      moduleSource.set(m, bytes);
      ino.wasmModule = m; ino.wasmData = ino.data; ino.wasmSize = ino.size;
    } catch { /* compiled lazily on exec instead */ }
  }
}

export function boot(k, rootfs, initPath = '/init') {
  if (!k.vfs.rootMount) loadRoot(k, rootfs);
  k.log(5, `Linux version ${k.uts.release} (${k.uts.builder}) (${k.uts.compiler}) ${k.uts.version}`);
  k.log(6, `Command line: ${k.cmdline}`);
  for (const d of k.ifaces) if (!d.loopback) k.logNic(d);
  k.log(6, 'Run /init as init process');
  const p = k.spawnInit(initPath, [initPath], ['HOME=/', 'TERM=linux']);
  // kernel threads occupy the pids after init, as on a real boot
  k.nextPid = 2 + k.kernelThreads().length;
  return p;
}

export { Kernel };
