// Links: what carries a NIC's Ethernet frames. Each link is
//   { send(frame), onframe: (frame) => {}, oncarrier: (up) => {}, close() }
//
//   lanLink(name)   every NaNite on this origin (tabs, workers) shares one
//                   broadcast segment over a BroadcastChannel
//   wsLink(url)     one frame per binary WebSocket message: the framing
//                   used by Ethernet-over-WebSocket relays and switches
//                   (e.g. websockproxy). Real internet through the relay.
//   memoryHub()     an in-process switch, for tests
import { LanRouter } from './router.js';

export function lanLink(name = 'nanite-lan') {
  const ch = new BroadcastChannel(name);
  const link = {
    send(frame) { ch.postMessage(frame); },
    onframe: null, oncarrier: null,
    close() { ch.close(); },
  };
  ch.onmessage = (e) => { if (e.data instanceof Uint8Array) link.onframe?.(e.data); };
  return link;
}

// Check a relay URL the way the browser will, so a bad one is reported
// instead of throwing inside the NIC setup. Returns an error string or null.
export function relayUrlProblem(url, pageProtocol = globalThis.location?.protocol) {
  let u;
  try { u = new URL(url); } catch { return `"${url}" is not a valid URL`; }
  if (u.protocol !== 'ws:' && u.protocol !== 'wss:') return `relay URLs start with ws:// or wss:// (got ${u.protocol})`;
  if (u.protocol === 'ws:' && pageProtocol === 'https:') return 'browsers block ws:// relays on https pages; use wss://';
  return null;
}

// link.ready resolves to true once the relay first connects, or false if it
// has not within `wait` ms (it keeps retrying in the background).
export function wsLink(url, wait = 5000) {
  let ws = null, closed = false, delay = 1000, readyResolve;
  const link = {
    send(frame) { if (ws && ws.readyState === 1) ws.send(frame); },
    onframe: null, oncarrier: null,
    ready: new Promise((r) => { readyResolve = r; }),
    close() { closed = true; ws?.close(); },
  };
  setTimeout(() => readyResolve(false), wait);
  const open = () => {
    try { ws = new WebSocket(url); } catch { readyResolve(false); return; }
    ws.binaryType = 'arraybuffer';
    ws.onopen = () => { delay = 1000; link.oncarrier?.(true); readyResolve(true); };
    ws.onmessage = (e) => { if (e.data instanceof ArrayBuffer) link.onframe?.(new Uint8Array(e.data)); };
    ws.onclose = () => {
      link.oncarrier?.(false);
      if (!closed) { setTimeout(open, delay); delay = Math.min(delay * 2, 30000); }
    };
    ws.onerror = () => {};
  };
  open();
  return link;
}

// Run the LAN's gateway in exactly one place. With Web Locks (secure
// contexts: https, localhost) that is whichever context holds the lock.
// Without them (a page served over plain http from a LAN address) the tabs
// elect one over a BroadcastChannel: each announces itself every second and
// the oldest one still announcing runs the gateway. Either way, when that
// tab closes another one takes over.
export function startLanGateway(name = 'nanite-lan', { locks = typeof navigator !== 'undefined' && !!navigator.locks } = {}) {
  let router = null, ch = null;
  const start = () => {
    ch = new BroadcastChannel(name);
    router = new LanRouter({ send: (f) => ch.postMessage(f) });
    ch.onmessage = (e) => { if (e.data instanceof Uint8Array) router.receive(e.data); };
  };
  const stop = () => { ch?.close(); ch = null; router = null; };
  if (locks) {
    navigator.locks.request(`${name}:gateway`, () => {
      start();
      return new Promise(() => {});                  // hold the lock while this context lives
    });
    return () => router;
  }
  const me = { id: Math.random().toString(36).slice(2), born: Date.now() };
  const peers = new Map();
  const ctl = new BroadcastChannel(`${name}:gateway`);
  ctl.onmessage = (e) => {
    const m = e.data;
    if (m && typeof m.id === 'string' && m.id !== me.id) peers.set(m.id, { id: m.id, born: m.born, seen: Date.now() });
  };
  const tick = () => {
    ctl.postMessage(me);
    const now = Date.now();
    for (const [id, p] of peers) if (now - p.seen > 3500) peers.delete(id);
    const oldest = [me, ...peers.values()].sort((a, b) => a.born - b.born || (a.id < b.id ? -1 : 1))[0];
    // wait a moment after starting, to hear from a gateway that already runs
    if (oldest === me && !router && now - me.born >= 1500) start();
    else if (oldest !== me && router) stop();
  };
  tick();
  setInterval(tick, 1000);
  return () => router;
}

export function memoryHub() {
  const ports = new Set();
  return {
    port() {
      const link = {
        send(frame) {
          const f = frame.slice();
          for (const p of ports) if (p !== link) setTimeout(() => p.onframe?.(f.slice()), 0);
        },
        onframe: null, oncarrier: null,
        close() { ports.delete(link); },
      };
      ports.add(link);
      return link;
    },
  };
}

export function randomMac() {
  const m = new Uint8Array(6);
  crypto.getRandomValues(m);
  m[0] = 0x52; m[1] = 0x54; m[2] = 0x00;            // the locally administered prefix QEMU uses
  return Array.from(m, x => x.toString(16).padStart(2, '0')).join(':');
}
