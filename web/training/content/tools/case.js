// Part "Tooling up": the logs the learner's scripts are tested on. They come
// from the Part I finale's case (the same intruder, the same auth log), plus
// logs made up for each test case. Expected results are worked out here, from
// the text of the logs, the way a correct script would.
import { dice, pad2 } from '../../lib.js';
import { finaleCase, authLog, AUTHLOG } from '../basics/ctf.js';
import { benchSetup, BENCH_PORT } from '../../bench.js';

export { AUTHLOG, BENCH_PORT };

// A chapter's setup: the bench and its cases, the finale's auth log, ~/bin.
export function setupWith(code, tier, cases, files = [], services = []) {
  const b = benchSetup(tier, cases);
  return {
    files: [{ path: AUTHLOG, owner: 0, mode: 0o644, text: mainLog(code) }, ...b.files, ...files,
      { path: '~/bin', owner: 'user', dir: true, keep: true, mode: 0o755 }],
    services: [b.service, ...services],
  };
}
// typed by the solver: write ~/bin/NAME with a here-document, make it executable
export const writeScript = (name, body) => [
  `cat > ~/bin/${name} <<'SCRIPT'\n${body.trim()}\nSCRIPT\n`, { wait: 600 }, `chmod +x ~/bin/${name}\n`];
export const runBench = (test, name, secs) => [`bench ${test} ~/bin/${name}\n`, { wait: secs * 1000 }];
// a wrong script for the solver test: it must not pass
export const wrongBench = (test, secs) => () => [...writeScript('wrong.sh', '#!/bin/sh\necho 0'), ...runBench(test, 'wrong.sh', secs + 3)];
// a quest passed on the bench
export const benched = (test) => (s) => !!s.svc(BENCH_PORT).passed[test];
export const OFFICE = '10.0.2.';
const STAFF = { alice: '10.0.2.10', bob: '10.0.2.11', carol: '10.0.2.12', bobby: '10.0.2.13' };
const GUESSES = ['root', 'admin', 'test', 'oracle', 'guest', 'pi', 'backup', 'user', 'ftp'];

// the run's case: the finale's intruder, and a dice per use
export const toolsCase = (code) => finaleCase(code);
export const diceFor = (code, what) => dice(`tools:${what}:${code}`);
export const mainLog = (code) => authLog(finaleCase(code));

// a made-up address outside the office
export const outsideIp = (d) => `${d.pick(['198.51.100', '203.0.113', '192.0.2'])}.${d.int(2, 250)}`;
export const stamp = (t, day = 14) => `Mar ${String(day).padStart(2, ' ')} ${[Math.floor(t / 3600), Math.floor(t / 60) % 60, t % 60].map(pad2).join(':')}`;

// A log: office logins (unless office: false), password guessers (brutes:
// [{ ip, n, win: account or undefined }]) and some noise, over one day.
export function makeLog(d, { day = 14, office = true, staff = Object.keys(STAFF), brutes = [], from = 6 * 3600, to = 23 * 3600, noise = 6 } = {}) {
  const ev = [];
  const at = () => d.int(from, to - 1);
  const port = () => d.int(40000, 60000);
  if (office) {
    for (const who of staff) {
      for (let i = d.int(2, 4); i > 0; i--) {
        const t = at();
        if (d.r() < 0.3) ev.push({ t: t - d.int(5, 30), line: `Failed password for ${who} from ${STAFF[who]} port ${port()} ssh2` });
        ev.push({ t, line: `Accepted password for ${who} from ${STAFF[who]} port ${port()} ssh2` });
      }
    }
  }
  for (const b of brutes) {
    let t = b.at ?? d.int(from, to - 1200);
    for (let i = 0; i < b.n; i++) {
      const name = b.users ? d.pick(b.users) : d.pick(GUESSES);
      const invalid = !['root', 'backup', 'user'].includes(name);
      ev.push({ t, line: `Failed password for ${invalid ? 'invalid user ' : ''}${name} from ${b.ip} port ${port()} ssh2` });
      t += d.int(2, 9);
    }
    if (b.win) ev.push({ t: t + d.int(5, 40), line: `Accepted password for ${b.win} from ${b.ip} port ${port()} ssh2` });
  }
  const ips = Object.values(STAFF);
  for (let i = 0; i < noise; i++) ev.push({ t: at(), line: `Connection closed by ${d.pick(ips)} port ${port()} [preauth]` });
  ev.sort((a, b) => a.t - b.t);
  return ev.map(e => `${stamp(e.t, day)} training sshd[${d.int(1000, 9999)}]: ${e.line}`).join('\n') + (ev.length ? '\n' : '');
}

// --- reading logs, as the scripts should -------------------------------------------
const LINE = /^(\w{3} +\d+ (\d\d:\d\d:\d\d)) \S+ sshd\[\d+\]: (Failed|Accepted) password for (invalid user )?(\S+) from (\S+) port \d+/;
export function entries(text) {
  return text.split('\n').filter(Boolean).map((l) => {
    const m = l.match(LINE);
    return m ? { line: l, stamp: m[1], time: m[2], ok: m[3] === 'Accepted', user: m[5], ip: m[6] } : { line: l, other: true };
  });
}
export const isOffice = (ip) => ip.startsWith(OFFICE);
// grep -w: the text, not inside a longer word
export const wordCount = (text, w) => text.split('\n').filter(Boolean)
  .filter(l => new RegExp(`(^|[^A-Za-z0-9_])${w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^A-Za-z0-9_]|$)`).test(l)).length;
// failed attempts per address, most first (counts are made distinct where it matters)
export function failCounts(text) {
  const n = new Map();
  for (const e of entries(text)) if (!e.other && !e.ok) n.set(e.ip, (n.get(e.ip) || 0) + 1);
  return [...n].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
}
