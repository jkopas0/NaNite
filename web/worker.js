// Runs the kernel in a Web Worker. Talks to the page with messages:
//   page -> worker: {type:'boot', cmdline, bootArgs, cols, rows, net, mac}   (bootArgs: appended to the default cmdline) | {type:'in', data} | {type:'resize', cols, rows}
//                   | {type:'restore', data, cols, rows, net, mac} (start from a snapshot file instead of booting)
//                   | {type:'save'} (snapshot the running system)
// net: 'lan' (default; shared by every NaNite tab on this origin, with a
// virtual gateway that serves DHCP/DNS/NTP), 'none', or a ws:// / wss://
// URL of an Ethernet-over-WebSocket relay (one frame per message).
//                   | {type:'probe', id, paths} | {type:'plant', files} | {type:'ctf', config}   (training mode, see campaign.js)
//   worker -> page: {type:'out', data} | {type:'status', text} | {type:'halt', why}
//                   | {type:'saved', data, name} | {type:'restored', screen} | {type:'error', text}
//                   | {type:'probe', id, ...}
import { createKernel, loadRoot, precompile, boot, DEFAULT_CMDLINE } from './kernel/index.js';
import { lanLink, wsLink, startLanGateway, randomMac, relayUrlProblem } from './net/links.js';
import { saveSnapshot, readSnapshot, restoreSnapshot, screenReplay } from './kernel/snapshot.js';
import { S } from './kernel/constants.js';

let k = null;
let size = { rows: 25, cols: 80 };   // latest terminal size, even before boot

async function fetchRootfs() {
  const res = await fetch('rootfs.cpio.gz');
  if (!res.ok) throw new Error(`rootfs.cpio.gz: HTTP ${res.status}`);
  const stream = res.body.pipeThrough(new DecompressionStream('gzip'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

let netProblem = null;                // shown once the system is up

async function newKernel(msg) {
  const kk = createKernel({
    cmdline: msg.cmdline || (msg.bootArgs ? `${DEFAULT_CMDLINE} ${msg.bootArgs}` : undefined),
    write(bytes) { postMessage({ type: 'out', data: bytes }, [bytes.buffer]); },
    onHalt(why) { postMessage({ type: 'halt', why }); },
  });
  kk.termResize(size.rows, size.cols);
  kk.udpServices = new Map();
  await attachNet(kk, msg.net || 'lan', msg.mac || randomMac());
  return kk;
}

async function start(msg) {
  postMessage({ type: 'status', text: 'loading rootfs' });
  const rootfs = await fetchRootfs();
  k = await newKernel(msg);
  loadRoot(k, rootfs);
  postMessage({ type: 'status', text: 'compiling' });
  await precompile(k);
  boot(k, rootfs);
  postMessage({ type: 'status', text: 'running' });
  if (netProblem) postMessage({ type: 'error', text: netProblem });
}

// Start from a snapshot file. eth0 keeps the snapshot's MAC address (and
// so its DHCP lease) but is plugged into this page's network.
// The file is read and checked before any kernel exists, so a bad file
// only produces an error message.
async function restore(msg) {
  postMessage({ type: 'status', text: 'checking save state' });
  const snap = await readSnapshot(new Uint8Array(msg.data));
  postMessage({ type: 'status', text: 'restoring' });
  const kk = await newKernel(msg);
  await restoreSnapshot(kk, snap);
  k = kk;
  const screen = screenReplay(k);
  postMessage({ type: 'restored', screen }, [screen.buffer]);
  k.termResize(size.rows, size.cols);
  postMessage({ type: 'status', text: 'running' });
  if (netProblem) postMessage({ type: 'error', text: netProblem });
}

async function save() {
  postMessage({ type: 'status', text: 'saving' });
  const data = await saveSnapshot(k, { net: k.ifaces.some(d => d.link) ? 'attached' : 'none' });
  const t = new Date(k.realtimeMs()).toISOString().replace(/\..*/, '').replace(/[-:]/g, '').replace('T', '-');
  postMessage({ type: 'saved', data, name: `${k.hostname || 'nanite'}-${t}.nanite` }, [data.buffer]);
  postMessage({ type: 'status', text: 'running' });
}

// eth0, wired to the chosen link. A relay URL that cannot work leaves eth0
// with no carrier (an unplugged cable) and says why; a relay is given a
// few seconds to connect before boot, so DHCP at boot finds its network.
async function attachNet(k, net, mac) {
  if (net === 'none') return;
  const relay = /^[a-z][a-z0-9+.-]*:\/\//i.test(net);
  if (relay) {
    const problem = relayUrlProblem(net);
    const link = problem ? null : wsLink(net);
    const dev = k.attachEther({ name: 'eth0', mac, link: link || { send() {} }, carrier: false });
    if (problem) { netProblem = `network: ${problem}`; return; }
    link.onframe = (f) => dev.receive(f);
    link.oncarrier = (up) => dev.setCarrier(up);
    postMessage({ type: 'status', text: 'connecting to relay' });
    if (!await link.ready) netProblem = `network: cannot reach relay ${net} yet (still trying)`;
    return;
  }
  const name = net === 'lan' ? 'nanite-lan' : `nanite-lan:${net}`;
  const link = lanLink(name);
  const dev = k.attachEther({ name: 'eth0', mac, link });
  link.onframe = (f) => dev.receive(f);
  startLanGateway(name);
}

// --- training mode: look at the learner's session from outside -----------
// The interactive shell is the newest non-root shell on the active console.
// BusyBox ash appends each command line to ~/.ash_history before running
// it, builtins (cd, echo, pwd) included, so the history says what was typed.
const dec = new TextDecoder();
const kproc = () => ({ root: k.vfs.rootMount.root, kernel: k, uid: 0, euid: 0, fsuid: 0, fsgid: 0, groups: [] });
function userShell() {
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
function lookup(path) { try { return k.vfs.resolve(kproc(), k.vfs.rootMount.root, path, true); } catch { return null; } }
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
function probe(paths) {
  const sh = k && !k.halted ? userShell() : null;
  if (!sh) return { ready: false };
  const home = homeOf(sh);
  const hist = fileInfo(lookup(home.replace(/\/$/, '') + '/.ash_history'));
  const files = {};
  for (const p of paths) files[p] = fileInfo(lookup(expand(p, home)));
  const procs = [...k.procs.values()].filter(p => p.state !== 'Z' && p.uid === sh.uid && p.execed).map(p => p.comm);
  const eth0 = k.ifaces.find(d => d.name === 'eth0');
  return {
    ctf: k.ctf ? { greeted: k.ctf.greeted, stage: k.ctf.stage } : null,
    ready: true, home, cwd: k.vfs.pathOf(sh, sh.cwd) || '?', procs, files,
    user: home.replace(/\/$/, '').split('/').pop(), host: k.hostname, ip: eth0?.addr ? dotted(eth0.addr) : null,
    history: hist?.text ? hist.text.split('\n').filter(l => l.trim()) : [],
  };
}
// files: [{ path, text | b64, owner: 'user'|'root'|uid number, gid, mode, keep, dir }]
//   keep: leave an existing entry alone; dir: a directory (its mode and owner
//   are set after the files inside it are written, so list it last)
function plant(files) {
  const sh = k && !k.halted ? userShell() : null;
  if (!sh) return;
  const home = homeOf(sh);
  const made = new Set();                    // directories this call created
  for (const f of files) {
    const uid = f.owner === 'user' ? sh.uid : typeof f.owner === 'number' ? f.owner : 0;
    const gid = f.gid ?? (f.owner === 'user' ? sh.gid : 0);
    const parts = expand(f.path, home).split('/').filter(Boolean);
    const name = parts.pop();
    let dir = k.vfs.rootMount.root;
    try {
      for (let i = 0; i < parts.length; i++) {
        let next = k.vfs.crossMount(k.vfs.dirLookup(dir, parts[i]));
        // follow symlinks (on Tiny Core /var/tmp -> /tmp)
        if (next && (next.mode & S.IFMT) === S.IFLNK) next = k.vfs.resolve(kproc(), k.vfs.rootMount.root, '/' + parts.slice(0, i + 1).join('/'), true);
        if (!next) { next = k.vfs.create(dir, parts[i], S.IFDIR | 0o755, uid, gid); made.add(next); }
        dir = next;
      }
      let ino = k.vfs.crossMount(k.vfs.dirLookup(dir, name));
      if (ino && f.keep && !made.has(ino)) continue;
      if (f.dir) {
        if (!ino) ino = k.vfs.create(dir, name, S.IFDIR | 0o755, uid, gid);
        ino.mode = S.IFDIR | (f.mode ?? 0o755);
        ino.uid = uid; ino.gid = gid;
        continue;
      }
      if (!ino) ino = k.vfs.create(dir, name, S.IFREG | (f.mode || 0o644), uid, gid);
      ino.truncate(0);
      ino.writeAt(0, f.b64 ? Uint8Array.from(atob(f.b64), c => c.charCodeAt(0)) : new TextEncoder().encode(f.text));
    } catch (e) { console.warn(`training: could not plant ${f.path}: ${e.message}`); }
  }
}

// The training finale's "incident console": a question-and-answer service on
// a UDP port of the training machine, answered from JS (k.udpServices).
// config: { port, ip, time, evidence } (the answers, and where the evidence is)
function ctfConsole(config) {
  const state = { greeted: false, stage: 0 };
  const Q = [
    'Q1: From which IP address did the intruder log in?',
    'Q2: At what time (HH:MM) did they log in?',
  ];
  // "3:07", "03:07" and "03:07:42" all say the same minute
  const hhmm = (a) => { const m = a.match(/(\d{1,2}):(\d{2})/); return m ? `${m[1].padStart(2, '0')}:${m[2]}` : ''; };
  const ok = [
    (a) => a === config.ip,
    (a) => hhmm(a) === config.time,
  ];
  const done = `Both correct. The second half of the flag is in ${config.evidence}.\nIt is not a text file.`;
  const enc = new TextEncoder();
  state.answer = (data) => {
    const text = new TextDecoder().decode(data).trim().toLowerCase();
    const first = !state.greeted;
    state.greeted = true;
    const ask = state.stage < Q.length ? Q[state.stage] : done;
    let reply;
    if (first || !text || text === 'help') {
      reply = 'STATION INCIDENT CONSOLE\nAnswer the questions to release the evidence. Send one answer per line.\n' + ask;
    } else if (state.stage >= Q.length) {
      reply = done;
    } else if (ok[state.stage](text)) {
      state.stage++;
      reply = 'Correct.\n' + (state.stage < Q.length ? Q[state.stage] : done);
    } else {
      reply = `Not correct: ${text}\n${ask}`;
    }
    return enc.encode(reply + '\n');
  };
  return state;
}

onmessage = (e) => {
  const m = e.data;
  if (m.type === 'boot') {
    if (m.rows > 0 && m.cols > 0) size = { rows: m.rows, cols: m.cols };
    start(m).catch(err => postMessage({ type: 'status', text: 'error: ' + err.message }));
  } else if (m.type === 'restore') {
    if (m.rows > 0 && m.cols > 0) size = { rows: m.rows, cols: m.cols };
    restore(m).catch(err => postMessage({ type: 'error', text: 'cannot load: ' + err.message }));
  } else if (m.type === 'save' && k && !k.halted) {
    save().catch(err => { postMessage({ type: 'status', text: 'running' }); postMessage({ type: 'error', text: 'save failed: ' + err.message }); });
  } else if (m.type === 'probe') postMessage({ type: 'probe', id: m.id, ...probe(m.paths || []) });
  else if (m.type === 'plant') plant(m.files || []);
  else if (m.type === 'ctf' && k) {
    // a new console only when the answers change, so progress survives a re-send
    if (JSON.stringify(k.ctfConfig) !== JSON.stringify(m.config)) {
      k.ctfConfig = m.config;
      k.ctf = ctfConsole(m.config);
      k.udpServices.set(m.config.port, (data) => k.ctf.answer(data));
    }
  }
  else if (m.type === 'in' && k) k.termInput(m.data);
  else if (m.type === 'resize') {
    if (m.rows > 0 && m.cols > 0) size = { rows: m.rows, cols: m.cols };
    if (k) k.termResize(size.rows, size.cols);
  }
};
