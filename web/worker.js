// Runs the kernel in a Web Worker. Talks to the page with messages:
//   page -> worker: {type:'boot', cmdline, cols, rows} | {type:'in', data} | {type:'resize', cols, rows}
//   worker -> page: {type:'out', data} | {type:'status', text} | {type:'halt', why}
import { createKernel, loadRoot, precompile, boot } from './kernel/index.js';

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
  loadRoot(k, rootfs);
  postMessage({ type: 'status', text: 'compiling' });
  await precompile(k);
  boot(k, rootfs);
  postMessage({ type: 'status', text: 'running' });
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
