// Helpers shared by the network stack: addresses, checksums, byte queues.

export const ETH_P_ALL = 0x0003, ETH_P_IP = 0x0800, ETH_P_ARP = 0x0806;
export const IPPROTO_ICMP = 1, IPPROTO_TCP = 6, IPPROTO_UDP = 17, IPPROTO_RAW = 255;
export const AF_UNIX = 1, AF_INET = 2, AF_INET6 = 10, AF_NETLINK = 16, AF_PACKET = 17;
export const SOCK_STREAM = 1, SOCK_DGRAM = 2, SOCK_RAW = 3, SOCK_PACKET = 10;

// struct ifreq flags
export const IFF = {
  UP: 0x1, BROADCAST: 0x2, DEBUG: 0x4, LOOPBACK: 0x8, POINTOPOINT: 0x10, NOTRAILERS: 0x20,
  RUNNING: 0x40, NOARP: 0x80, PROMISC: 0x100, ALLMULTI: 0x200, MULTICAST: 0x1000,
};
// route flags
export const RTF = { UP: 0x1, GATEWAY: 0x2, HOST: 0x4, REJECT: 0x200 };

export const BCAST = 0xffffffff;

export const ipStr = (n) => `${n >>> 24}.${(n >>> 16) & 255}.${(n >>> 8) & 255}.${n & 255}`;
export const macStr = (m) => Array.from(m, b => b.toString(16).padStart(2, '0')).join(':');
export function parseMac(s) {
  const m = /^([0-9a-f]{1,2})[:-]([0-9a-f]{1,2})[:-]([0-9a-f]{1,2})[:-]([0-9a-f]{1,2})[:-]([0-9a-f]{1,2})[:-]([0-9a-f]{1,2})$/i.exec(String(s).trim());
  return m ? Uint8Array.from(m.slice(1), x => parseInt(x, 16)) : null;
}
export const isMulticast = (ip) => (ip >>> 28) === 14;
export const isLoopback = (ip) => (ip >>> 24) === 127;
export const macEq = (a, ao, b, bo = 0) => a[ao] === b[bo] && a[ao + 1] === b[bo + 1] && a[ao + 2] === b[bo + 2] &&
  a[ao + 3] === b[bo + 3] && a[ao + 4] === b[bo + 4] && a[ao + 5] === b[bo + 5];
export const MAC_BCAST = new Uint8Array([255, 255, 255, 255, 255, 255]);
export const MAC_ZERO = new Uint8Array(6);

// /proc/net prints a network-order address as a little-endian hex word:
// 127.0.0.1 -> "0100007F"
export const hexLE = (n) => [n & 255, (n >>> 8) & 255, (n >>> 16) & 255, n >>> 24]
  .map(b => b.toString(16).toUpperCase().padStart(2, '0')).join('');

export const rd16 = (b, o) => (b[o] << 8) | b[o + 1];
export const rd32 = (b, o) => ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;
export const wr16 = (b, o, v) => { b[o] = (v >>> 8) & 255; b[o + 1] = v & 255; };
export const wr32 = (b, o, v) => { b[o] = v >>> 24; b[o + 1] = (v >>> 16) & 255; b[o + 2] = (v >>> 8) & 255; b[o + 3] = v & 255; };

// Internet checksum: sum of 16-bit words, folded. `init` lets a
// pseudo-header sum be added in.
export function csumPartial(b, off, len, init = 0) {
  let s = init;
  const end = off + (len & ~1);
  for (let i = off; i < end; i += 2) s += (b[i] << 8) | b[i + 1];
  if (len & 1) s += b[off + len - 1] << 8;
  return s;
}
export function csumFold(s) {
  while (s > 0xffff) s = (s & 0xffff) + Math.floor(s / 65536);
  return ~s & 0xffff;
}
export const csum = (b, off, len) => csumFold(csumPartial(b, off, len));
export const pseudoSum = (src, dst, proto, len) =>
  (src >>> 16) + (src & 0xffff) + (dst >>> 16) + (dst & 0xffff) + proto + len;

// TCP sequence-number arithmetic (mod 2^32)
export const seqAdd = (a, n) => (a + n) >>> 0;
export const seqDiff = (a, b) => (a - b) | 0;          // signed a - b
export const seqLt = (a, b) => ((a - b) | 0) < 0;
export const seqLe = (a, b) => ((a - b) | 0) <= 0;
export const seqGt = (a, b) => ((a - b) | 0) > 0;
export const seqGe = (a, b) => ((a - b) | 0) >= 0;

// A FIFO of bytes backed by one growable buffer.
export class ByteQ {
  constructor(cap = 4096) { this.buf = new Uint8Array(cap); this.head = 0; this.length = 0; }
  push(bytes) {
    const need = this.head + this.length + bytes.length;
    if (need > this.buf.length) {
      if (this.length + bytes.length <= this.buf.length / 2) {
        this.buf.copyWithin(0, this.head, this.head + this.length);
      } else {
        let cap = this.buf.length;
        while (cap < this.length + bytes.length) cap *= 2;
        const nb = new Uint8Array(cap);
        nb.set(this.buf.subarray(this.head, this.head + this.length));
        this.buf = nb;
      }
      this.head = 0;
    }
    this.buf.set(bytes, this.head + this.length);
    this.length += bytes.length;
  }
  peek(off, len) {
    len = Math.max(0, Math.min(len, this.length - off));
    return this.buf.subarray(this.head + off, this.head + off + len);
  }
  drop(n) {
    n = Math.min(n, this.length);
    this.head += n; this.length -= n;
    if (this.length === 0) this.head = 0;
  }
  take(n) { const b = this.peek(0, n).slice(); this.drop(b.length); return b; }
  clear() { this.head = 0; this.length = 0; }
}
