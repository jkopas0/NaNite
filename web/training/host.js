// The training machine's side of training mode, run next to the kernel (in
// the worker, or in a Node test): look at the learner's session from
// outside, plant a chapter's files, and answer its network services.
import { S } from '../kernel/constants.js';
import { parseAnswer, judge } from './bench.js';

// The interactive shell is the newest non-root shell on the active console.
// BusyBox ash appends each command line to ~/.ash_history before running
// it, builtins (cd, echo, pwd) included, so the history says what was typed.
const dec = new TextDecoder();
const kproc = (k) => ({ root: k.vfs.rootMount.root, kernel: k, uid: 0, euid: 0, fsuid: 0, fsgid: 0, groups: [] });
function userShell(k) {
  const vt = k.getVt(k.activeVt);
  let best = null;
  for (const p of k.procs.values()) {
    if (p.state === 'Z' || p.uid === 0 || !(p.comm === 'sh' || p.comm === 'ash')) continue;
    if (p.ctty && p.ctty !== vt) continue;
    if (!best || p.pid > best.pid) best = p;
  }
  return best;
}
const homeOf = (sh) => (sh.envp.find(e => e.startsWith('HOME=')) || 'HOME=/').slice(5) || '/';
const expand = (path, home) => path === '~' ? home : path.startsWith('~/') ? home.replace(/\/$/, '') + path.slice(1) : path;
function lookup(k, path) { try { return k.vfs.resolve(kproc(k), k.vfs.rootMount.root, path, true); } catch { return null; } }
function fileInfo(ino) {
  if (!ino) return null;
  const t = ino.mode & S.IFMT;
  // ino and mtime tell "the same file, untouched" from "made or changed since"
  const info = { type: t === S.IFDIR ? 'dir' : t === S.IFREG ? 'file' : 'other', mode: ino.mode & 0o7777,
    ino: ino.ino, mtime: ino.mtime ? ino.mtime.sec * 1e3 + Math.floor(ino.mtime.nsec / 1e6) : 0 };
  if (info.type === 'file') { info.size = ino.size; info.text = dec.decode(ino.contentBytes().subarray(0, 8192)); }
  if (info.type === 'dir' && !ino.dyn) info.names = [...ino.entries.keys()].slice(0, 1000);
  return info;
}
const dotted = (a) => [a >>> 24, (a >>> 16) & 255, (a >>> 8) & 255, a & 255].join('.');

export function probe(k, paths) {
  const sh = k && !k.halted ? userShell(k) : null;
  if (!sh) return { ready: false };
  const home = homeOf(sh);
  const hist = fileInfo(lookup(k, home.replace(/\/$/, '') + '/.ash_history'));
  const files = {};
  for (const p of paths) files[p] = fileInfo(lookup(k, expand(p, home)));
  const procs = [...k.procs.values()].filter(p => p.state !== 'Z' && p.uid === sh.uid && p.execed).map(p => p.comm);
  const eth0 = k.ifaces.find(d => d.name === 'eth0');
  const services = {};
  for (const [port, s] of k.training?.services || []) services[port] = { greeted: s.greeted, stage: s.stage, done: s.done, passed: { ...s.passed } };
  return {
    services,
    ready: true, home, cwd: k.vfs.pathOf(sh, sh.cwd) || '?', procs, files,
    user: home.replace(/\/$/, '').split('/').pop(), host: k.hostname, ip: eth0?.addr ? dotted(eth0.addr) : null,
    history: hist?.text ? hist.text.split('\n').filter(l => l.trim()) : [],
  };
}

// files: [{ path, text | b64, owner: 'user'|'root'|uid number, gid, mode, keep, dir, mtime }]
//   keep: leave an existing entry alone; dir: a directory (its mode and owner
//   are set after the files inside it are written, so list it last);
//   mtime: seconds relative to now (negative: in the past)
export function plant(k, files) {
  const sh = k && !k.halted ? userShell(k) : null;
  if (!sh) return;
  const home = homeOf(sh);
  const made = new Set();                    // directories this call created
  const now = k.realtimeMs ? k.realtimeMs() : Date.now();
  for (const f of files) {
    const uid = f.owner === 'user' ? sh.uid : typeof f.owner === 'number' ? f.owner : 0;
    const gid = f.gid ?? (f.owner === 'user' ? sh.gid : typeof f.owner === 'number' ? f.owner : 0);
    const parts = expand(f.path, home).split('/').filter(Boolean);
    const name = parts.pop();
    let dir = k.vfs.rootMount.root;
    try {
      for (let i = 0; i < parts.length; i++) {
        let next = k.vfs.crossMount(k.vfs.dirLookup(dir, parts[i]));
        // follow symlinks (on Tiny Core /var/tmp -> /tmp)
        if (next && (next.mode & S.IFMT) === S.IFLNK) next = k.vfs.resolve(kproc(k), k.vfs.rootMount.root, '/' + parts.slice(0, i + 1).join('/'), true);
        if (!next) { next = k.vfs.create(dir, parts[i], S.IFDIR | 0o755, uid, gid); made.add(next); }
        dir = next;
      }
      let ino = k.vfs.crossMount(k.vfs.dirLookup(dir, name));
      if (ino && f.keep && !made.has(ino)) continue;
      if (f.dir) {
        if (!ino) ino = k.vfs.create(dir, name, S.IFDIR | 0o755, uid, gid);
        ino.mode = S.IFDIR | (f.mode ?? 0o755);
      } else {
        if (!ino) ino = k.vfs.create(dir, name, S.IFREG | (f.mode || 0o644), uid, gid);
        ino.truncate(0);
        ino.writeAt(0, f.b64 ? Uint8Array.from(atob(f.b64), c => c.charCodeAt(0)) : new TextEncoder().encode(f.text));
        if (f.mode != null) ino.mode = S.IFREG | f.mode;
      }
      ino.uid = uid; ino.gid = gid;
      if (f.mtime != null) {
        const ms = now + f.mtime * 1000;
        ino.mtime = { sec: Math.floor(ms / 1000), nsec: (ms % 1000) * 1e6 };
      }
    } catch (e) { console.warn(`training: could not plant ${f.path}: ${e.message}`); }
  }
}

// --- question-and-answer services on UDP ports ---------------------------------
// config: { port, title, intro, questions: [{ ask, answer, match }], done }
//   match: 'ci' (the default; answer may be a list of accepted spellings),
//          'hhmm' ("3:07", "03:07" and "03:07:42" are the same minute),
//          'set' (answer is a list: all of it, in any order, nothing else)
const MATCH = {
  ci: (a, want) => [].concat(want).some(w => a === String(w).toLowerCase()),
  hhmm: (a, want) => { const m = a.match(/(\d{1,2}):(\d{2})/); return !!m && `${m[1].padStart(2, '0')}:${m[2]}` === want; },
  set: (a, want) => {
    const got = new Set(a.split(/[\s,]+/).filter(Boolean));
    return got.size === want.length && want.every(w => got.has(String(w).toLowerCase()));
  },
};
function quiz(config) {
  const state = { greeted: false, stage: 0, done: false };
  const Q = config.questions;
  const enc = new TextEncoder();
  const head = `${config.title}\n${config.intro}\n`;
  state.answer = (data) => {
    const text = new TextDecoder().decode(data).trim().toLowerCase();
    const first = !state.greeted;
    state.greeted = true;
    const ask = state.stage < Q.length ? Q[state.stage].ask : config.done;
    let reply;
    if (first || !text || text === 'help') reply = head + ask;
    else if (state.stage >= Q.length) reply = config.done;
    else if ((MATCH[Q[state.stage].match || 'ci'])(text, Q[state.stage].answer)) {
      state.stage++;
      state.done = state.stage >= Q.length;
      reply = 'Correct.\n' + (state.done ? config.done : Q[state.stage].ask);
    } else reply = `Not correct: ${text}\n${ask}`;
    return enc.encode(reply + '\n');
  };
  return state;
}
// --- the test bench (see bench.js) ---------------------------------------------
// config: { kind: 'bench', port, reveal, quests: { TEST: [{ out, exit, match, tmpclean, files }] } }
// A message may come in several datagrams; they are joined per sending port
// until the end marker. passed[TEST]: every case passed on its latest run.
function bench(config) {
  const state = { greeted: false, stage: 0, done: false, passed: {} };
  const results = {}, partial = new Map();
  const enc = new TextEncoder();
  state.answer = (data, from) => {
    state.greeted = true;
    const key = from?.sport ?? 0;
    const text = (partial.get(key) || '') + new TextDecoder().decode(data);
    if (!/(^|\n)@@bench-end@@(\n|$)/.test(text)) { partial.set(key, text.slice(-65536)); return null; }
    partial.delete(key);
    const a = parseAnswer(text);
    const cases = a && config.quests[a.test];
    if (!cases?.[a.n - 1]) return enc.encode('FAIL  this is not a case the bench knows\n');
    const r = judge(cases[a.n - 1], a, config.reveal);
    (results[a.test] ??= [])[a.n - 1] = r.ok;
    state.passed[a.test] = cases.every((_, i) => results[a.test][i] === true);
    state.stage = Object.values(state.passed).filter(Boolean).length;
    state.done = Object.keys(config.quests).every(q => state.passed[q]);
    return enc.encode(r.text + '\n');
  };
  return state;
}

// --- a growing log ------------------------------------------------------------------
// config: { kind: 'feed', port: NAME, path, every: seconds, lines: [...] }
// Appends the next line to `path` every `every` seconds; stage: lines appended.
// (Not a network service: `port` is only its name.)
function feed(k, config) {
  const state = { greeted: false, stage: 0, done: false, passed: {} };
  const timer = setInterval(() => {
    if (k.halted || k.training?.services.get(config.port) !== state) { clearInterval(timer); return; }
    if (state.stage >= config.lines.length) { state.done = true; clearInterval(timer); return; }
    const ino = lookup(k, config.path);
    if (!ino) return;
    ino.writeAt(ino.size, new TextEncoder().encode(config.lines[state.stage] + '\n'));
    const ms = k.realtimeMs ? k.realtimeMs() : Date.now();
    ino.mtime = { sec: Math.floor(ms / 1000), nsec: (ms % 1000) * 1e6 };
    state.stage++;
  }, config.every * 1000);
  state.stop = () => clearInterval(timer);
  return state;
}

// Set the chapter's services. A service keeps its progress when the same
// config is sent again (the page re-sends it after a reload of the panel).
export function setServices(k, list) {
  k.training ??= { services: new Map(), configs: new Map() };
  const t = k.training;
  const want = new Map(list.map(c => [c.port, c]));
  const drop = (port) => { t.services.get(port)?.stop?.(); t.services.delete(port); t.configs.delete(port); k.udpServices?.delete(port); };
  for (const port of [...t.services.keys()]) if (!want.has(port)) drop(port);
  for (const [port, c] of want) {
    const json = JSON.stringify(c);
    if (t.configs.get(port) === json) continue;
    drop(port);
    t.configs.set(port, json);
    const svc = c.kind === 'feed' ? feed(k, c) : c.kind === 'bench' ? bench(c) : quiz(c);
    t.services.set(port, svc);
    if (svc.answer) k.udpServices?.set(port, (data, from) => svc.answer(data, from));
  }
}
