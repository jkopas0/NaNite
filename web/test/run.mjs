// Boot the kernel in Node with the host terminal as the console.
//   node web/test/run.mjs [--script "cmds"] [--timeout ms] [--init /init] [--debug] [--net]
// With --script, the text is typed into the console (once a prompt appears)
// and output is printed; the run ends after --timeout ms. --net adds eth0 on
// a private segment with the LAN gateway (DHCP, DNS, NTP); see net.mjs for
// several machines. --save FILE writes a snapshot of the system when the run
// ends; --restore FILE starts from one instead of booting.
import { readFileSync, writeFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { createKernel, boot } from '../kernel/index.js';
import { saveSnapshot, restoreSnapshot, screenReplay } from '../kernel/snapshot.js';
import { memoryHub } from '../net/links.js';
import { LanRouter } from '../net/router.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const opt = (n, d) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : d; };
const flag = (n) => args.includes(n);

const rootfsPath = opt('--rootfs', path.join(here, '..', 'rootfs.cpio.gz'));
const scriptFile = opt('--script-file', null);
const script = scriptFile ? readFileSync(scriptFile, 'utf8').replace(/\r/g, '').trimEnd().split('\n').join('\\n') : opt('--script', null);
const timeout = +opt('--timeout', script ? 60000 : 0);
const waitFor = opt('--wait', ':~$ ');
const debug = flag('--debug');

let output = '';
const k = createKernel({
  debug,
  cmdline: opt('--cmdline', undefined),
  write(bytes) {
    const s = Buffer.from(bytes).toString('utf8');
    output += s;
    process.stdout.write(bytes);
  },
  onHalt(why) { setTimeout(() => process.exit(0), 50); },
});
k.termResize(process.stdout.rows || 25, process.stdout.columns || 80);
if (flag('--net')) {
  const hub = memoryHub();
  const gwPort = hub.port();
  const gw = new LanRouter({ send: (f) => gwPort.send(f) });
  gwPort.onframe = (f) => gw.receive(f);
  const link = hub.port();
  const dev = k.attachEther({ name: 'eth0', mac: '52:54:00:12:34:56', link });
  link.onframe = (f) => dev.receive(f);
}

const t0 = Date.now();
const restoreFrom = opt('--restore', null);
const saveTo = opt('--save', null);
if (restoreFrom) {
  await restoreSnapshot(k, readFileSync(restoreFrom));
  const screen = screenReplay(k);
  output += Buffer.from(screen).toString('utf8');
  process.stdout.write(screen);
  process.stderr.write(`\n[run.mjs] restored ${restoreFrom} in ${Date.now() - t0} ms\n`);
} else {
  boot(k, new Uint8Array(gunzipSync(readFileSync(rootfsPath))), opt('--init', '/init'));
}
const finish = async () => {
  if (saveTo) {
    const t = Date.now();
    const snap = await saveSnapshot(k);
    writeFileSync(saveTo, snap);
    process.stderr.write(`\n[run.mjs] saved ${saveTo}: ${(snap.length / 1048576).toFixed(1)} MiB in ${Date.now() - t} ms\n`);
  }
  process.exit(0);
};

if (script) {
  let sent = false;
  const iv = setInterval(() => {
    if (!sent && output.includes(waitFor)) {
      sent = true;
      process.stderr.write(`\n[run.mjs] prompt after ${((Date.now() - t0) / 1000).toFixed(2)}s\n`);
      const lines = script.split('\\n');
      let i = 0;
      const next = () => {
        if (i >= lines.length) return;
        const line = lines[i++];
        // "^C", "^Z", "^D" ... alone on a line send that control character
        if (/^\^[A-Z[\\\]^_]$/.test(line)) k.termInput(Uint8Array.of(line.charCodeAt(1) - 64));
        else k.termInput(new TextEncoder().encode(line + '\r'));
        setTimeout(next, +opt('--delay', 400));
      };
      next();
    }
  }, 50);
  setTimeout(() => {
    clearInterval(iv);
    process.stderr.write(`\n[run.mjs] ${((Date.now() - t0) / 1000).toFixed(1)}s, ${k.procs.size} procs\n`);
    if (flag('--dump')) for (const p of k.procs.values())
      process.stderr.write(`  pid ${p.pid} ppid ${p.ppid} pgid ${p.pgid} sid ${p.sid} ${p.state}${p.stopped ? 'T' : ''} ${p.comm} argv=${JSON.stringify(p.argv)} ctty=${p.ctty?.name} waits=${p.waitQueues.length} pending=${p.pending} mask=${p.sigmask}\n`);
    finish();
  }, timeout);
} else {
  if (process.stdin.isTTY) process.stdin.setRawMode(true);
  process.stdin.on('data', (d) => k.termInput(new Uint8Array(d)));
  process.stdout.on('resize', () => k.termResize(process.stdout.rows, process.stdout.columns));
  if (timeout) setTimeout(finish, timeout);
}
