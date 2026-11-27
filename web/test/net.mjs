// Boot several kernels on one in-process Ethernet segment with the LAN
// gateway, type a script into each and print what they show.
//   node web/test/net.mjs [--timeout ms] [--delay ms] [--loss 0.05] [--reorder 0.05] FILE...
// Each FILE is the script for one host (host N gets hostname nodeN). Lines
// "@wait <ms>" pause the script.
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { createKernel, boot } from '../kernel/index.js';
import { memoryHub } from '../net/links.js';
import { LanRouter } from '../net/router.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const opt = (n, d) => { const i = args.indexOf(n); if (i < 0) return d; const v = args[i + 1]; args.splice(i, 2); return v; };
const timeout = +opt('--timeout', 60000);
const delay = +opt('--delay', 500);
const loss = +opt('--loss', 0);         // drop this fraction of frames between hosts
const reorder = +opt('--reorder', 0);   // and delay this fraction by 20 ms
const dump = args.includes('--dump') ? (args.splice(args.indexOf('--dump'), 1), true) : false;
const rootfs = new Uint8Array(gunzipSync(readFileSync(opt('--rootfs', path.join(here, '..', 'rootfs.cpio.gz')))));
const files = args;

const hub = memoryHub();
const gwPort = hub.port();
const gw = new LanRouter({ send: (f) => gwPort.send(f) });
gwPort.onframe = (f) => gw.receive(f);

const hosts = files.map((file, n) => {
  const name = `node${n + 1}`;
  let out = '';
  const k = createKernel({
    write(b) { out += Buffer.from(b).toString('utf8'); },
    onHalt() {},
  });
  k.termResize(50, 150);
  const link = hub.port();
  if (loss || reorder) {
    const send = link.send;
    link.send = (f) => {
      if (Math.random() < loss) return;
      if (Math.random() < reorder) setTimeout(() => send(f), 20); else send(f);
    };
  }
  const dev = k.attachEther({ name: 'eth0', mac: `52:54:00:00:00:${(n + 1).toString(16).padStart(2, '0')}`, link });
  link.onframe = (f) => dev.receive(f);
  boot(k, rootfs);
  const lines = readFileSync(file, 'utf8').replace(/\r/g, '').trimEnd().split('\n');
  const h = { name, k, get out() { return out; } };
  const iv = setInterval(() => {
    if (!/[$#] $/.test(out)) return;
    clearInterval(iv);
    let i = 0;
    const next = () => {
      if (i >= lines.length) return;
      const line = lines[i++];
      const w = /^@wait (\d+)$/.exec(line);
      if (w) return setTimeout(next, +w[1]);
      if (/^\^[A-Z]$/.test(line)) k.termInput(Uint8Array.of(line.charCodeAt(1) - 64));
      else k.termInput(new TextEncoder().encode(line + '\r'));
      setTimeout(next, delay);
    };
    next();
  }, 50);
  return h;
});

setTimeout(() => {
  for (const h of hosts) {
    const o = h.out;
    const i = o.lastIndexOf('Unofficial; not affiliated');
    process.stdout.write(`\n======== ${h.name} ========\n` + (i >= 0 ? o.slice(o.indexOf('\n', i) + 1) : o).replace(/\x1b\[[0-9;]*[A-Za-z]/g, '') + '\n');
    if (dump) for (const t of h.k.tcpSocks) {
      process.stdout.write(`  ${t.tcpState} ${t.lport}->${t.rport} una=${t.sndUna} nxt=${t.sndNxt} max=${t.sndMax} sndq=${t.sndq.length} rcvNxt=${t.rcvNxt} rcvq=${t.rcvq.length} ooo=${t.ooo?.length}/${t.oooBytes} wnd=${t.sndWnd} cwnd=${t.cwnd} ssth=${t.ssthresh} rto=${t.rto} retries=${t.retries} backoff=${t.backoff} rtx=${!!t.timers.rtx} lastAdv-rcvNxt=${(t.lastAdv - t.rcvNxt) | 0}\n`);
    }
  }
  process.exit(0);
}, timeout);
