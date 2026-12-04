// Runs the kernel in a Web Worker. Talks to the page with messages:
//   page -> worker: {type:'boot', cmdline, bootArgs, cols, rows, net, mac}   (bootArgs: appended to the default cmdline) | {type:'in', data} | {type:'resize', cols, rows}
//                   | {type:'restore', data, cols, rows, net, mac} (start from a snapshot file instead of booting)
//                   | {type:'save'} (snapshot the running system)
// net: 'lan' (default; shared by every NaNite tab on this origin, with a
// virtual gateway that serves DHCP/DNS/NTP), 'none', or a ws:// / wss://
// URL of an Ethernet-over-WebSocket relay (one frame per message).
//                   | {type:'probe', id, paths} | {type:'plant', files} | {type:'services', list}   (training mode, see training/host.js)
//   worker -> page: {type:'out', data} | {type:'status', text} | {type:'halt', why}
//                   | {type:'saved', data, name} | {type:'restored', screen} | {type:'error', text}
//                   | {type:'probe', id, ...}
import { createKernel, loadRoot, precompile, boot, DEFAULT_CMDLINE } from './kernel/index.js';
import { lanLink, wsLink, startLanGateway, randomMac, relayUrlProblem } from './net/links.js';
import { saveSnapshot, readSnapshot, restoreSnapshot, screenReplay } from './kernel/snapshot.js';
import { probe, plant, setServices } from './training/host.js';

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
  } else if (m.type === 'probe') postMessage({ type: 'probe', id: m.id, ...probe(k, m.paths || []) });
  else if (m.type === 'plant') plant(k, m.files || []);
  else if (m.type === 'services' && k) setServices(k, m.list || []);
  else if (m.type === 'in' && k) k.termInput(m.data);
  else if (m.type === 'resize') {
    if (m.rows > 0 && m.cols > 0) size = { rows: m.rows, cols: m.cols };
    if (k) k.termResize(size.rows, size.cols);
  }
};
