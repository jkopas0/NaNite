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

export function wsLink(url) {
  let ws = null, closed = false, delay = 1000;
  const link = {
    send(frame) { if (ws && ws.readyState === 1) ws.send(frame); },
    onframe: null, oncarrier: null,
    close() { closed = true; ws?.close(); },
  };
  const open = () => {
    ws = new WebSocket(url);
    ws.binaryType = 'arraybuffer';
    ws.onopen = () => { delay = 1000; link.oncarrier?.(true); };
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

// Run the LAN's gateway in exactly one place: whichever context holds the
// lock. When that tab closes, another one takes over.
export function startLanGateway(name = 'nanite-lan') {
  if (typeof navigator === 'undefined' || !navigator.locks) return null;
  let router = null;
  navigator.locks.request(`${name}:gateway`, () => {
    const ch = new BroadcastChannel(name);
    router = new LanRouter({ send: (f) => ch.postMessage(f) });
    ch.onmessage = (e) => { if (e.data instanceof Uint8Array) router.receive(e.data); };
    return new Promise(() => {});                    // hold the lock while this context lives
  });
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
