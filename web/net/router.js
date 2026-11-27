// A small virtual gateway for the NaNite LAN, the way QEMU's user-mode
// network has one: it answers ARP and ping, leases addresses over DHCP,
// serves DNS for the LAN's own host names (from the DHCP hostname option),
// answers NTP, and sends the ICMP errors a router with no uplink would.
// It is another host on the wire, so it speaks Ethernet frames only.

const IP = (s) => s.split('.').reduce((a, x) => ((a << 8) | +x) >>> 0, 0);
const ipStr = (n) => `${n >>> 24}.${(n >>> 16) & 255}.${(n >>> 8) & 255}.${n & 255}`;
const macKey = (b, o = 0) => Array.from(b.subarray(o, o + 6), x => x.toString(16).padStart(2, '0')).join(':');
const rd16 = (b, o) => (b[o] << 8) | b[o + 1];
const rd32 = (b, o) => ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;
const wr16 = (b, o, v) => { b[o] = (v >>> 8) & 255; b[o + 1] = v & 255; };
const wr32 = (b, o, v) => { b[o] = v >>> 24; b[o + 1] = (v >>> 16) & 255; b[o + 2] = (v >>> 8) & 255; b[o + 3] = v & 255; };
function csum(b, off, len, init = 0) {
  let s = init;
  for (let i = 0; i + 1 < len; i += 2) s += (b[off + i] << 8) | b[off + i + 1];
  if (len & 1) s += b[off + len - 1] << 8;
  while (s > 0xffff) s = (s & 0xffff) + Math.floor(s / 65536);
  return ~s & 0xffff;
}
const BCAST_MAC = new Uint8Array(6).fill(255);

export class LanRouter {
  constructor(o = {}) {
    this.send = o.send;
    this.mac = Uint8Array.from((o.mac || '52:54:00:12:35:02').split(':').map(x => parseInt(x, 16)));
    this.ip = IP(o.ip || '10.0.2.2');
    this.prefix = o.prefix ?? 24;
    this.mask = (this.prefix ? (0xffffffff << (32 - this.prefix)) : 0) >>> 0;
    this.net = (this.ip & this.mask) >>> 0;
    this.bcast = (this.net | ~this.mask) >>> 0;
    this.domain = o.domain || 'lan';
    this.poolFirst = (this.net + (o.poolStart ?? 15)) >>> 0;
    this.poolLast = (this.bcast - 1) >>> 0;
    this.leaseSecs = o.leaseSecs ?? 86400;
    this.now = o.now || (() => Date.now());
    this.leases = new Map();      // mac -> { ip, host, expires }
    this.seen = new Map();        // ip -> { mac, t } from traffic on the wire
    this.declined = new Map();    // ip -> until
    this.ipId = 1;
  }

  // ---- wire --------------------------------------------------------------------------------------
  receive(frame) {
    if (!(frame instanceof Uint8Array)) frame = new Uint8Array(frame);
    if (frame.length < 14) return;
    const toUs = frame.every((x, i) => i >= 6 || x === this.mac[i]);
    const bcast = frame[0] & 1;
    if (!toUs && !bcast) return;
    const type = rd16(frame, 12);
    const src = frame.subarray(6, 12);
    if (type === 0x0806) this.arp(frame.subarray(14));
    else if (type === 0x0800) this.ipIn(frame.subarray(14), src);
  }
  xmit(dstMac, type, payload) {
    const f = new Uint8Array(Math.max(60, 14 + payload.length));
    f.set(dstMac, 0); f.set(this.mac, 6); wr16(f, 12, type); f.set(payload, 14);
    this.send(f);
  }
  learn(ip, mac) {
    if (!ip || ip === this.ip || ((ip & this.mask) >>> 0) !== this.net || (mac[0] & 1)) return;
    this.seen.set(ip, { mac: macKey(mac), macBytes: Uint8Array.from(mac), t: this.now() });
  }
  macFor(ip) { return this.seen.get(ip)?.macBytes || null; }

  arp(a) {
    if (a.length < 28 || rd16(a, 0) !== 1 || rd16(a, 2) !== 0x0800) return;
    const op = rd16(a, 6), sha = a.slice(8, 14), sip = rd32(a, 14), tip = rd32(a, 24);
    this.learn(sip, sha);
    if (op === 1 && tip === this.ip) {
      const r = new Uint8Array(28);
      wr16(r, 0, 1); wr16(r, 2, 0x0800); r[4] = 6; r[5] = 4; wr16(r, 6, 2);
      r.set(this.mac, 8); wr32(r, 14, this.ip); r.set(sha, 18); wr32(r, 24, sip);
      this.xmit(sha, 0x0806, r);
    }
  }

  // ---- IPv4 ------------------------------------------------------------------------------------------
  ipOut(dstMac, dst, proto, payload, ttl = 64, src = this.ip) {
    const id = this.ipId = (this.ipId + 1) & 0xffff;
    const max = 1480;
    for (let off = 0; off === 0 || off < payload.length; off += max) {
      const part = payload.subarray(off, Math.min(payload.length, off + max));
      const more = off + part.length < payload.length;
      const p = new Uint8Array(20 + part.length);
      p[0] = 0x45; wr16(p, 2, p.length); wr16(p, 4, id); wr16(p, 6, (more ? 0x2000 : 0) | (off >> 3));
      p[8] = ttl; p[9] = proto; wr32(p, 12, src); wr32(p, 16, dst);
      wr16(p, 10, csum(p, 0, 20));
      p.set(part, 20);
      this.xmit(dstMac, 0x0800, p);
    }
  }
  udpOut(dstMac, dst, sport, dport, data) {
    const u = new Uint8Array(8 + data.length);
    wr16(u, 0, sport); wr16(u, 2, dport); wr16(u, 4, u.length); u.set(data, 8);
    const ps = (this.ip >>> 16) + (this.ip & 0xffff) + (dst >>> 16) + (dst & 0xffff) + 17 + u.length;
    const c = csum(u, 0, u.length, ps);
    wr16(u, 6, c === 0 ? 0xffff : c);
    this.ipOut(dstMac, dst, 17, u);
  }
  icmpError(pkt, srcMac, type, code) {
    const ihl = (pkt[0] & 15) * 4;
    if (pkt[9] === 1 && pkt.length > ihl && ![0, 8].includes(pkt[ihl])) return;   // never about ICMP errors
    const take = Math.min(pkt.length, ihl + 8 + 520);
    const m = new Uint8Array(8 + take);
    m[0] = type; m[1] = code; m.set(pkt.subarray(0, take), 8);
    wr16(m, 2, csum(m, 0, m.length));
    this.ipOut(srcMac, rd32(pkt, 12), 1, m);
  }
  ipIn(p, srcMac) {
    if (p.length < 20 || (p[0] >> 4) !== 4) return;
    const ihl = (p[0] & 15) * 4, total = rd16(p, 2);
    if (total > p.length || total < ihl || csum(p, 0, ihl) !== 0) return;
    p = p.subarray(0, total);
    const src = rd32(p, 12), dst = rd32(p, 16), proto = p[9], ttl = p[8];
    this.learn(src, srcMac);
    if (rd16(p, 6) & 0x3fff) {
      if (dst !== this.ip) return;
      p = this.reassemble(p, ihl);
      if (!p) return;
    }
    const l4 = p.subarray(ihl);
    const local = dst === this.ip;
    const bc = dst === 0xffffffff || dst === this.bcast;
    if (!local && !bc) {
      // Anything addressed beyond the LAN comes to us as the gateway. There
      // is no uplink: say so the way a router does.
      if (((dst & this.mask) >>> 0) === this.net || (dst >>> 28) === 14) return;
      if (ttl <= 1) this.icmpError(p, srcMac, 11, 0);
      else this.icmpError(p, srcMac, 3, 0);
      return;
    }
    if (proto === 1 && local && l4.length >= 8 && l4[0] === 8 && csum(l4, 0, l4.length) === 0) {
      const r = l4.slice(); r[0] = 0; r[2] = r[3] = 0;
      wr16(r, 2, csum(r, 0, r.length));
      this.ipOut(srcMac, src, 1, r);
      return;
    }
    if (proto === 17 && l4.length >= 8) {
      const sport = rd16(l4, 0), dport = rd16(l4, 2);
      const data = l4.subarray(8, rd16(l4, 4));
      if (dport === 67) return this.dhcp(data, srcMac);
      if (!local) return;
      if (dport === 53) return this.dns(data, srcMac, src, sport);
      if (dport === 123) return this.ntp(data, srcMac, src, sport);
      this.icmpError(p, srcMac, 3, 3);
      return;
    }
    if (proto === 6 && local && l4.length >= 20) {
      // closed port: RST
      const flags = l4[13];
      if (flags & 4) return;
      const seq = rd32(l4, 4), ack = rd32(l4, 8);
      const plen = l4.length - (l4[12] >> 4) * 4 + ((flags & 2) ? 1 : 0) + (flags & 1);
      const t = new Uint8Array(20);
      wr16(t, 0, rd16(l4, 2)); wr16(t, 2, rd16(l4, 0));
      if (flags & 16) { wr32(t, 4, ack); t[13] = 4; }
      else { wr32(t, 8, (seq + plen) >>> 0); t[13] = 4 | 16; }
      t[12] = 5 << 4;
      const ps = (this.ip >>> 16) + (this.ip & 0xffff) + (src >>> 16) + (src & 0xffff) + 6 + 20;
      wr16(t, 16, csum(t, 0, 20, ps));
      this.ipOut(srcMac, src, 6, t);
      return;
    }
    if (local && proto !== 1) this.icmpError(p, srcMac, 3, 2);
  }

  reassemble(p, ihl) {
    this.frags ||= new Map();
    const key = `${rd32(p, 12)}:${rd16(p, 4)}:${p[9]}`;
    let q = this.frags.get(key);
    if (!q) { q = { parts: [], total: -1, hdr: null, t: this.now() }; this.frags.set(key, q); }
    for (const [k, v] of this.frags) if (this.now() - v.t > 30000) this.frags.delete(k);
    const frag = rd16(p, 6), off = (frag & 0x1fff) * 8, data = p.slice(ihl);
    if (!(frag & 0x2000)) q.total = off + data.length;
    if (off === 0) q.hdr = p.slice(0, ihl);
    q.parts.push([off, data]);
    if (q.total < 0 || !q.hdr) return null;
    q.parts.sort((a, b) => a[0] - b[0]);
    let have = 0;
    for (const [o, d] of q.parts) { if (o > have) return null; have = Math.max(have, o + d.length); }
    if (have < q.total) return null;
    this.frags.delete(key);
    const out = new Uint8Array(ihl + q.total);
    out.set(q.hdr);
    for (const [o, d] of q.parts) out.set(d.subarray(0, Math.min(d.length, q.total - o)), ihl + o);
    wr16(out, 2, out.length); wr16(out, 6, 0);
    return out;
  }

  // ---- DHCP ------------------------------------------------------------------------------------------
  ipFree(ip, mac) {
    if (ip < this.poolFirst || ip > this.poolLast || ip === this.ip) return false;
    if ((this.declined.get(ip) || 0) > this.now()) return false;
    for (const [m, l] of this.leases) if (m !== mac && l.ip === ip && l.expires > this.now()) return false;
    const s = this.seen.get(ip);
    if (s && s.mac !== mac && this.now() - s.t < 300000) return false;
    return true;
  }
  allocate(mac, want) {
    const l = this.leases.get(mac);
    if (l && this.ipFree(l.ip, mac)) return l.ip;
    if (want && this.ipFree(want, mac)) return want;
    // a stable first choice per MAC, so a host tends to get the same address back
    let h = 0;
    for (const c of mac) h = (h * 31 + c.charCodeAt(0)) >>> 0;
    const n = this.poolLast - this.poolFirst + 1;
    for (let i = 0; i < n; i++) {
      const ip = (this.poolFirst + ((h + i) % n)) >>> 0;
      if (this.ipFree(ip, mac)) return ip;
    }
    return 0;
  }
  dhcp(d, srcMac) {
    if (d.length < 240 || d[0] !== 1 || rd32(d, 236) !== 0x63825363) return;
    const opts = new Map();
    for (let i = 240; i < d.length;) {
      const t = d[i];
      if (t === 255) break;
      if (t === 0) { i++; continue; }
      const len = d[i + 1];
      opts.set(t, d.subarray(i + 2, i + 2 + len));
      i += 2 + len;
    }
    const type = opts.get(53)?.[0];
    const chaddr = d.slice(28, 34);
    const mac = macKey(chaddr);
    const ciaddr = rd32(d, 12);
    const req = opts.has(50) ? rd32(opts.get(50), 0) : 0;
    const sid = opts.has(54) ? rd32(opts.get(54), 0) : 0;
    const host = opts.has(12) ? new TextDecoder().decode(opts.get(12)).replace(/[^A-Za-z0-9-]/g, '').toLowerCase() : '';
    const reply = (msgType, yiaddr, withLease = true) => {
      const r = new Uint8Array(300 + 64);
      r[0] = 2; r[1] = 1; r[2] = 6; r.set(d.subarray(4, 8), 4);
      r.set(d.subarray(10, 12), 10);
      wr32(r, 12, ciaddr); wr32(r, 16, yiaddr); wr32(r, 20, this.ip);
      r.set(d.subarray(28, 44), 28);
      wr32(r, 236, 0x63825363);
      let o = 240;
      const opt = (t, bytes) => { r[o++] = t; r[o++] = bytes.length; r.set(bytes, o); o += bytes.length; };
      const ip4 = (v) => { const b = new Uint8Array(4); wr32(b, 0, v); return b; };
      opt(53, [msgType]);
      opt(54, ip4(this.ip));
      if (msgType !== 6) {
        if (withLease) {
          opt(51, ip4(this.leaseSecs));
          opt(58, ip4(this.leaseSecs >>> 1));
          opt(59, ip4(Math.floor(this.leaseSecs * 7 / 8)));
        }
        opt(1, ip4(this.mask));
        opt(28, ip4(this.bcast));
        opt(3, ip4(this.ip));
        opt(6, ip4(this.ip));
        opt(15, new TextEncoder().encode(this.domain));
      }
      r[o++] = 255;
      const out = r.subarray(0, Math.max(300, o));
      const bflag = d[10] & 0x80;
      if (msgType === 6 || bflag || (!ciaddr && !yiaddr)) this.udpOut(BCAST_MAC, 0xffffffff, 67, 68, out);
      else if (ciaddr) this.udpOut(this.macFor(ciaddr) || chaddr, ciaddr, 67, 68, out);
      else this.udpOut(chaddr, yiaddr, 67, 68, out);
    };
    if (type === 1) {                                   // DISCOVER
      const ip = this.allocate(mac, req);
      if (ip) reply(2, ip);
    } else if (type === 3) {                            // REQUEST
      if (sid && sid !== this.ip) return;               // the client chose another server
      const want = req || ciaddr;
      if (!want) return;
      if (((want & this.mask) >>> 0) !== this.net || !this.ipFree(want, mac)) return reply(6, 0);
      this.leases.set(mac, { ip: want, host: host || this.leases.get(mac)?.host || '', expires: this.now() + this.leaseSecs * 1000 });
      this.seen.set(want, { mac, macBytes: chaddr, t: this.now() });
      reply(5, want);
    } else if (type === 4) {                            // DECLINE
      if (req) this.declined.set(req, this.now() + 600000);
      this.leases.delete(mac);
    } else if (type === 7) {                            // RELEASE
      const l = this.leases.get(mac);
      if (l && l.ip === ciaddr) this.leases.delete(mac);
    } else if (type === 8 && ciaddr) {                  // INFORM
      reply(5, 0, false);
    }
  }

  // ---- DNS (authoritative for the LAN's names only) ---------------------------------------------------
  lookup(name) {
    name = name.toLowerCase().replace(/\.$/, '');
    const suffix = '.' + this.domain;
    const inZone = name === this.domain || name.endsWith(suffix);
    const short = name.endsWith(suffix) ? name.slice(0, -suffix.length) : name;
    if (short === 'gateway' || short === 'router' || short === this.domain) return { ip: this.ip, inZone: true };
    for (const l of this.leases.values()) if (l.host && l.host === short && l.expires > this.now()) return { ip: l.ip, inZone: true };
    return { ip: 0, inZone };
  }
  reverse(ip) {
    if (ip === this.ip) return 'gateway.' + this.domain;
    for (const l of this.leases.values()) if (l.ip === ip && l.host) return `${l.host}.${this.domain}`;
    return null;
  }
  dns(q, srcMac, src, sport) {
    if (q.length < 12 || (q[2] & 0x80) || rd16(q, 4) !== 1) return;
    let i = 12; const labels = [];
    while (i < q.length && q[i]) {
      if (q[i] & 0xc0) return;
      labels.push(new TextDecoder().decode(q.subarray(i + 1, i + 1 + q[i])));
      i += 1 + q[i];
    }
    i++;
    if (i + 4 > q.length) return;
    const qtype = rd16(q, i), qclass = rd16(q, i + 2);
    const qend = i + 4;
    const name = labels.join('.');
    const answers = [];
    let rcode = 0;
    const enc = (s) => {
      const parts = s.split('.').filter(Boolean);
      const out = [];
      for (const p of parts) { const b = new TextEncoder().encode(p); out.push(b.length, ...b); }
      out.push(0);
      return out;
    };
    const m = /^(\d+)\.(\d+)\.(\d+)\.(\d+)\.in-addr\.arpa$/i.exec(name);
    if (m && qclass === 1) {
      const ip = IP(`${m[4]}.${m[3]}.${m[2]}.${m[1]}`);
      const host = this.reverse(ip);
      if (!host) rcode = 3;
      else if (qtype === 12 || qtype === 255) answers.push([12, enc(host)]);
    } else {
      const r = this.lookup(name);
      if (!r.ip) rcode = 3;                             // NXDOMAIN (no uplink to ask further)
      else if (qclass === 1 && (qtype === 1 || qtype === 255)) answers.push([1, [r.ip >>> 24, (r.ip >>> 16) & 255, (r.ip >>> 8) & 255, r.ip & 255]]);
    }
    const out = [...q.subarray(0, qend)];
    out[2] = 0x80 | (q[2] & 0x79) | 0x04;               // QR, opcode, AA, RD
    out[3] = 0x80 | rcode;                              // RA
    out[6] = 0; out[7] = answers.length; out[8] = out[9] = out[10] = out[11] = 0;
    for (const [type, rdata] of answers) out.push(0xc0, 12, 0, type, 0, 1, 0, 0, 0, 60, rdata.length >> 8, rdata.length & 255, ...rdata);
    this.udpOut(srcMac, src, 53, sport, Uint8Array.from(out));
  }

  // ---- NTP (server mode 4, time from the host) ---------------------------------------------------------
  ntp(q, srcMac, src, sport) {
    if (q.length < 48 || (q[0] & 7) !== 3) return;
    const r = new Uint8Array(48);
    const now = this.now() / 1000 + 2208988800;
    const ts = (o, t) => { wr32(r, o, Math.floor(t) >>> 0); wr32(r, o + 4, Math.floor((t % 1) * 4294967296) >>> 0); };
    r[0] = (q[0] & 0x38) | 4; r[1] = 2; r[2] = q[2]; r[3] = 0xec;
    wr32(r, 4, 0); wr32(r, 8, 0x10); r.set([76, 79, 67, 76], 12);   // "LOCL"
    ts(16, now - 16);
    r.set(q.subarray(40, 48), 24);
    ts(32, now); ts(40, now);
    this.udpOut(srcMac, src, 123, sport, r);
  }
}
