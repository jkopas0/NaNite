// Runs the kernel in a Web Worker. Talks to the page with messages:
//   page -> worker: {type:'boot', cmdline, cols, rows, net, mac} | {type:'in', data} | {type:'resize', cols, rows}
// net: 'lan' (default; shared by every NaNite tab on this origin, with a
// virtual gateway that serves DHCP/DNS/NTP), 'none', or a ws:// / wss://
// URL of an Ethernet-over-WebSocket relay (one frame per message).
//   worker -> page: {type:'out', data} | {type:'status', text} | {type:'halt', why}
import { createKernel, loadRoot, precompile, boot } from './kernel/index.js';
import { lanLink, wsLink, startLanGateway, randomMac } from './net/links.js';

let k = null;
let size = { rows: 25, cols: 80 };   // latest terminal size, even before boot

async function fetchRootfs() {
  const res = await fetch('rootfs.cpio.gz');
  if (!res.ok) throw new Error(`rootfs.cpio.gz: HTTP ${res.status}`);
  const stream = res.body.pipeThrough(new DecompressionStream('gzip'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

async function start(msg) {
  postMessage({ type: 'status', text: 'loading rootfs' });
  const rootfs = await fetchRootfs();
  k = createKernel({
    cmdline: msg.cmdline || undefined,
    write(bytes) { postMessage({ type: 'out', data: bytes }, [bytes.buffer]); },
    onHalt(why) { postMessage({ type: 'halt', why }); },
  });
  k.termResize(size.rows, size.cols);
  attachNet(k, msg.net || 'lan', msg.mac || randomMac());
  loadRoot(k, rootfs);
  postMessage({ type: 'status', text: 'compiling' });
  await precompile(k);
  boot(k, rootfs);
  postMessage({ type: 'status', text: 'running' });
}

// eth0, wired to the chosen link
function attachNet(k, net, mac) {
  if (net === 'none') return;
  const ws = /^wss?:\/\//.test(net);
  const link = ws ? wsLink(net) : lanLink(net === 'lan' ? 'nanite-lan' : `nanite-lan:${net}`);
  const dev = k.attachEther({ name: 'eth0', mac, link, carrier: !ws });
  link.onframe = (f) => dev.receive(f);
  link.oncarrier = (up) => dev.setCarrier(up);
  if (!ws) startLanGateway(net === 'lan' ? 'nanite-lan' : `nanite-lan:${net}`);
}

onmessage = (e) => {
  const m = e.data;
  if (m.type === 'boot') {
    if (m.rows > 0 && m.cols > 0) size = { rows: m.rows, cols: m.cols };
    start(m).catch(err => postMessage({ type: 'status', text: 'error: ' + err.message }));
  } else if (m.type === 'in' && k) k.termInput(m.data);
  else if (m.type === 'resize') {
    if (m.rows > 0 && m.cols > 0) size = { rows: m.rows, cols: m.cols };
    if (k) k.termResize(size.rows, size.cols);
  }
};
