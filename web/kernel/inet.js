// The IPv4 network stack below the socket calls: network devices
// (loopback and Ethernet NICs whose frames a host-side "link" carries),
// routing, ARP, IPv4 with fragmentation, ICMP, UDP, raw and packet
// sockets, and the /proc/net views of all of it. TCP is in tcp.js and the
// socket system calls are in net.js.
//
// Frames are processed like a softirq: received frames (and everything
// sent through loopback) go on a queue that the scheduler drains between
// processes, so protocol code never re-enters itself.
import { E } from './constants.js';
import { fail } from './vfs.js';
import { WaitQueue, hide } from './sched.js';
import {
  ETH_P_ALL, ETH_P_IP, ETH_P_ARP, IPPROTO_ICMP, IPPROTO_TCP, IPPROTO_UDP, IPPROTO_RAW,
  AF_INET, AF_PACKET, SOCK_DGRAM, SOCK_RAW, SOCK_PACKET, IFF, RTF, BCAST,
  macStr, parseMac, isMulticast, isLoopback, macEq, MAC_BCAST, MAC_ZERO, hexLE,
  rd16, rd32, wr16, wr32, csum, csumPartial, csumFold, pseudoSum,
} from './netutil.js';

const ARPHRD_ETHER = 1, ARPHRD_LOOPBACK = 772;
const PACKET_HOST = 0, PACKET_BROADCAST = 1, PACKET_MULTICAST = 2, PACKET_OTHERHOST = 3, PACKET_OUTGOING = 4;

export class NetDev {
  constructor(k, o) {
    this.k = k;
    this.name = o.name;
    this.index = o.index;
    this.type = o.type;                       // ARPHRD_*
    this.mac = o.mac || new Uint8Array(6);
    this.flags = o.flags;
    this.mtu = o.mtu;
    this.txq = o.txq ?? 1000;
    this.addr = 0; this.mask = 0; this.bcast = 0;
    this.carrier = o.carrier ?? true;
    this.link = o.link || null;               // { send(frame) } for NICs
    this.mcast = new Set();                   // joined IPv4 groups
    this.stats = { rxB: 0, rxP: 0, rxErr: 0, rxDrop: 0, rxMcast: 0, txB: 0, txP: 0, txErr: 0, txDrop: 0, txCarrier: 0 };
  }
  get up() { return (this.flags & IFF.UP) !== 0; }
  get loopback() { return this.type === ARPHRD_LOOPBACK; }
  // host side: a frame arrived from the wire
  receive(frame) {
    if (!(frame instanceof Uint8Array)) frame = new Uint8Array(frame);
    this.k.netEnqueue(this, frame);
  }
  setCarrier(on) {
    on = !!on;
    if (on === this.carrier) return;
    this.carrier = on;
    if (this.up) {
      this.k.log(6, `${this.name}: link ${on ? 'up' : 'down'}`);
      this.k.updateRunning(this);
    }
  }
  updateRunning() {
    if (this.up && this.carrier) this.flags |= IFF.RUNNING; else this.flags &= ~IFF.RUNNING;
  }
}

// A socket (struct sock). TCP keeps its connection state on the same object.
export class Sock {
  constructor(k, domain, type, proto, uid) {
    this.k = k;
    this.domain = domain; this.type = type; this.proto = proto;
    this.uid = uid;
    this.ino = 0;
    this.wq = new WaitQueue();
    this.err = 0;
    this.laddr = 0; this.lport = 0; this.raddr = 0; this.rport = 0;
    this.connected = false;
    this.shutRd = false; this.shutWr = false;
    this.rxq = []; this.rxBytes = 0; this.drops = 0;
    this.o = {
      reuseaddr: false, reuseport: false, broadcast: false, keepalive: false, dontroute: false,
      bindDev: 0, rcvTimeo: 0, sndTimeo: 0, ttl: -1, tos: 0, hdrincl: proto === IPPROTO_RAW,
      pktinfo: false, recverr: false, nodelay: false, linger: null, rcvbuf: 212992, sndbuf: 212992,
      mcastTtl: 1, mcastLoop: true, mcastIf: 0, auxdata: false, icmpFilter: 0, rcvlowat: 1,
      mtuDisc: 1, oobinline: false, priority: 0, mark: 0, cork: false, quickack: true,
      maxseg: 0, keepIdle: 7200, keepIntvl: 75, keepCnt: 9,
    };
  }
  wake() { this.wq.wakeAll(this.k); }
}

export function installInet(K) {
  const P = K.prototype;

  P.initNet = function () {
    const lo = new NetDev(this, { name: 'lo', index: 1, type: ARPHRD_LOOPBACK, flags: IFF.LOOPBACK, mtu: 65536 });
    this.ifaces = [lo];
    this.lo = lo;
    this.routes = [];
    this.neigh = [];
    this.netQ = [];
    this.netPending = false;
    this.udpSocks = new Set(); this.rawSocks = new Set(); this.pktSocks = new Set();
    this.pingSocks = new Set(); this.tcpSocks = new Set();
    this.ipId = (Math.random() * 65536) | 0;
    this.frags = new Map();
    this.ackPending = new Set();
    this.netSysctl = {
      ip_forward: 0, ip_default_ttl: 64, ip_local_port_range: [32768, 60999], ping_group_range: [1, 0],
      icmp_echo_ignore_all: 0, icmp_echo_ignore_broadcasts: 1, tcp_syn_retries: 6, tcp_synack_retries: 5,
      tcp_retries2: 15, tcp_fin_timeout: 60, tcp_keepalive_time: 7200, tcp_keepalive_intvl: 75,
      tcp_keepalive_probes: 9, somaxconn: 4096, tcp_rmem: [4096, 131072, 6291456], tcp_wmem: [4096, 16384, 4194304],
    };
    this.snmp = {
      Ip: { InReceives: 0, InHdrErrors: 0, InAddrErrors: 0, InDelivers: 0, InUnknownProtos: 0, InDiscards: 0, OutRequests: 0, OutNoRoutes: 0, ReasmReqds: 0, ReasmOKs: 0, ReasmFails: 0, FragOKs: 0, FragCreates: 0 },
      Icmp: { InMsgs: 0, InErrors: 0, InDestUnreachs: 0, InTimeExcds: 0, InEchos: 0, InEchoReps: 0, OutMsgs: 0, OutDestUnreachs: 0, OutEchos: 0, OutEchoReps: 0 },
      Tcp: { ActiveOpens: 0, PassiveOpens: 0, AttemptFails: 0, EstabResets: 0, InSegs: 0, OutSegs: 0, RetransSegs: 0, InErrs: 0, OutRsts: 0 },
      Udp: { InDatagrams: 0, NoPorts: 0, InErrors: 0, OutDatagrams: 0, RcvbufErrors: 0 },
    };
  };

  // Host API: add an Ethernet NIC. `link.send(frame)` puts a frame on the
  // wire; the host calls dev.receive(frame) for frames from it and
  // dev.setCarrier() when the link comes and goes.
  P.attachEther = function ({ name, mac, link, carrier = true, mtu = 1500 }) {
    const index = Math.max(...this.ifaces.map(i => i.index)) + 1;
    name ||= `eth${this.ifaces.filter(i => !i.loopback).length}`;
    if (typeof mac === 'string') mac = parseMac(mac);
    if (!mac || mac.length !== 6) throw new Error('attachEther: bad MAC address');
    const dev = new NetDev(this, { name, index, type: ARPHRD_ETHER, mac: Uint8Array.from(mac), flags: IFF.BROADCAST | IFF.MULTICAST, mtu, carrier, link });
    this.ifaces.push(dev);
    if (this.procs.size) this.logNic(dev);            // else boot() logs it in order
    return dev;
  };

  P.logNic = function (dev) { this.log(6, `${dev.name}: registered as Ethernet device, MAC ${macStr(dev.mac)}`); };
  P.devByIndex = function (i) { return this.ifaces.find(d => d.index === i) || null; };
  P.devByName = function (n) { return this.ifaces.find(d => d.name === n) || null; };
  P.isLocalAddr = function (ip) {
    if (isLoopback(ip)) return this.lo.up;
    return this.ifaces.some(d => d.up && d.addr && d.addr === ip);
  };
  P.updateRunning = function (dev) {
    dev.updateRunning();
    this.syncRoutes(dev);
  };

  // ---- softirq ------------------------------------------------------------------------------
  P.netEnqueue = function (dev, frame) {
    this.netQ.push([dev, frame]);
    this.netRaise();
  };
  P.netRaise = function () {
    if (this.netPending || this.halted) return;
    this.netPending = true;
    this.setTimeout(() => { this.netPending = false; this.netRun(); }, 0);
  };
  P.netRun = function () {
    for (let n = 0; this.netQ.length && n < 4096; n++) {
      const [dev, frame, loop] = this.netQ.shift();
      try {
        if (loop) this.ipLocalDeliver(dev, frame, loop);    // our own broadcast/multicast, looped back
        else this.etherInput(dev, frame);
      } catch (e) {
        this.log(3, `net: dropped frame on ${dev.name}: ${e && e.message}`);
        if (this.opts.debug) console.error(e);
      }
    }
    this.tcpFlushAcks?.();
    if (this.netQ.length) this.netRaise();
  };

  // ---- link layer -----------------------------------------------------------------------------
  P.devXmit = function (dev, frame) {
    if (!dev.up) { dev.stats.txDrop++; fail(E.ENETDOWN); }
    if (dev.loopback) {
      dev.stats.txP++; dev.stats.txB += frame.length;
      this.netEnqueue(dev, frame);
      return;
    }
    if (frame.length < 60) { const f = new Uint8Array(60); f.set(frame); frame = f; }
    if (!dev.carrier || !dev.link) { dev.stats.txCarrier++; dev.stats.txErr++; return; }
    dev.stats.txP++; dev.stats.txB += frame.length;
    for (const s of this.pktSocks) if (s.proto === ETH_P_ALL && (!s.ifindex || s.ifindex === dev.index)) this.packetDeliver(s, dev, frame, PACKET_OUTGOING);
    try { dev.link.send(frame); } catch { dev.stats.txErr++; }
  };
  P.etherFrame = function (dev, dstMac, type, payload) {
    const f = new Uint8Array(14 + payload.length);
    f.set(dstMac, 0); f.set(dev.mac, 6); wr16(f, 12, type);
    f.set(payload, 14);
    return f;
  };
  P.etherInput = function (dev, frame) {
    if (!dev.up || frame.length < 14) { dev.stats.rxDrop++; return; }
    let pkttype = PACKET_HOST;
    if (!dev.loopback) {
      if (macEq(frame, 0, MAC_BCAST)) pkttype = PACKET_BROADCAST;
      else if (frame[0] & 1) pkttype = PACKET_MULTICAST;
      else if (!macEq(frame, 0, dev.mac)) pkttype = PACKET_OTHERHOST;
      if (pkttype === PACKET_OTHERHOST && !(dev.flags & IFF.PROMISC)) return;
      if (pkttype === PACKET_MULTICAST && !(dev.flags & (IFF.PROMISC | IFF.ALLMULTI)) && !this.mcastMacWanted(dev, frame)) return;
    }
    dev.stats.rxP++; dev.stats.rxB += frame.length;
    if (pkttype === PACKET_MULTICAST) dev.stats.rxMcast++;
    const type = rd16(frame, 12);
    for (const s of this.pktSocks) {
      if (s.ifindex && s.ifindex !== dev.index) continue;
      if (s.proto !== ETH_P_ALL && s.proto !== type) continue;
      this.packetDeliver(s, dev, frame, pkttype);
    }
    if (pkttype === PACKET_OTHERHOST) return;
    if (type === ETH_P_ARP) this.arpInput(dev, frame.subarray(14));
    else if (type === ETH_P_IP) this.ipInput(dev, frame.subarray(14), pkttype);
  };
  P.mcastMacWanted = function (dev, frame) {
    if (frame[0] !== 1 || frame[1] !== 0 || frame[2] !== 0x5e) return false;
    const low = ((frame[3] & 0x7f) << 16) | (frame[4] << 8) | frame[5];
    if (low === 1) return true;                         // 224.0.0.1 all-hosts
    for (const g of dev.mcast) if ((g & 0x7fffff) === low) return true;
    return false;
  };

  // ---- packet sockets -------------------------------------------------------------------
  P.packetDeliver = function (s, dev, frame, pkttype) {
    const data = s.type === SOCK_DGRAM ? frame.slice(14) : frame.slice();
    if (s.rxBytes + data.length > s.o.rcvbuf) { s.drops++; return; }
    s.rxq.push({ data, size: data.length, ll: { ifindex: dev.index, proto: rd16(frame, 12), hatype: dev.type, pkttype, addr: frame.slice(6, 12) } });
    s.rxBytes += data.length;
    s.wake();
  };
  P.packetSend = function (s, data, ll) {
    const dev = this.devByIndex(ll.ifindex || s.ifindex);
    if (!dev) fail(E.ENXIO);
    if (!dev.up) fail(E.ENETDOWN);
    let frame;
    if (s.type === SOCK_DGRAM) {
      if (data.length > dev.mtu) fail(E.EMSGSIZE);
      const dst = ll.addr && ll.halen >= 6 ? ll.addr.subarray(0, 6) : MAC_BCAST;
      frame = this.etherFrame(dev, dst, ll.proto || s.proto, data);
    } else {
      if (data.length > dev.mtu + 14) fail(E.EMSGSIZE);
      if (data.length < 14) fail(E.EINVAL);
      frame = data.slice();
    }
    this.devXmit(dev, frame);
    return data.length;
  };

  // ---- ARP -------------------------------------------------------------------------------------
  P.neighFind = function (dev, ip) { return this.neigh.find(n => n.dev === dev && n.ip === ip); };
  P.arpSend = function (dev, op, tha, tip, dstMac = MAC_BCAST, sip = dev.addr) {
    const a = new Uint8Array(28);
    wr16(a, 0, 1); wr16(a, 2, ETH_P_IP); a[4] = 6; a[5] = 4; wr16(a, 6, op);
    a.set(dev.mac, 8); wr32(a, 14, sip);
    a.set(tha, 18); wr32(a, 24, tip);
    this.devXmit(dev, this.etherFrame(dev, dstMac, ETH_P_ARP, a));
  };
  P.arpInput = function (dev, a) {
    if (a.length < 28 || rd16(a, 0) !== 1 || rd16(a, 2) !== ETH_P_IP || a[4] !== 6 || a[5] !== 4) return;
    if (dev.flags & IFF.NOARP) return;
    const op = rd16(a, 6), sha = a.slice(8, 14), sip = rd32(a, 14), tip = rd32(a, 24);
    if (sha[0] & 1) return;                               // multicast sender: bogus
    const forUs = tip !== 0 && this.ifaces.some(d => d.up && d.addr === tip && !d.loopback);
    let n = sip ? this.neighFind(dev, sip) : null;
    if (n && n.state !== 'PERM') this.neighUpdate(n, sha);
    else if (!n && forUs && sip && op === 1) {
      n = { dev, ip: sip, mac: sha, state: 'REACHABLE', queue: [], tries: 0, timer: null, updated: this.uptimeMs() };
      this.neigh.push(n);
    }
    if (op === 1 && forUs) this.arpSend(dev, 2, sha, sip, sha, tip);
  };
  P.neighUpdate = function (n, mac) {
    n.mac = mac; n.state = 'REACHABLE'; n.updated = this.uptimeMs(); n.tries = 0;
    if (n.timer) { clearTimeout(n.timer); n.timer = null; }
    n.due = null;
    const q = n.queue; n.queue = [];
    for (const pkt of q) { try { this.devXmit(n.dev, this.etherFrame(n.dev, n.mac, ETH_P_IP, pkt)); } catch {} }
  };
  // Send an IP packet to a next hop on an Ethernet device, resolving it.
  P.neighOutput = function (dev, nh, pkt) {
    let n = this.neighFind(dev, nh);
    if (n && (n.state === 'REACHABLE' || n.state === 'PERM' || n.state === 'STALE')) {
      this.devXmit(dev, this.etherFrame(dev, n.mac, ETH_P_IP, pkt));
      return;
    }
    if (!n) { n = { dev, ip: nh, mac: MAC_ZERO, state: 'INCOMPLETE', queue: [], tries: 0, timer: null, updated: this.uptimeMs() }; this.neigh.push(n); }
    if (n.queue.length >= 101) n.queue.shift();
    n.queue.push(pkt);
    if (n.state !== 'INCOMPLETE' || !n.timer) {
      n.state = 'INCOMPLETE'; n.tries = 0;
      this.neighProbe(n);
    }
  };
  P.neighProbe = function (n) {
    if (n.tries >= 3) {
      // unresolved: tell local senders (ICMP host unreachable to ourselves)
      n.state = 'FAILED'; n.timer = null; n.due = null;
      const q = n.queue; n.queue = [];
      for (const pkt of q) this.icmpSendError(pkt, 3, 1, n.dev);
      return;
    }
    n.tries++;
    try { this.arpSend(n.dev, 1, MAC_ZERO, n.ip); } catch {}
    this.neighArm(n, 1000);
  };
  P.neighArm = function (n, ms) {
    n.due = this.uptimeMs() + ms;
    hide(n, 'timer', this.setTimeout(() => { n.timer = null; n.due = null; this.neighProbe(n); }, Math.max(0, ms)));
  };
  P.neighFlush = function (dev) {
    for (const n of this.neigh) if (n.dev === dev && n.timer) clearTimeout(n.timer);
    this.neigh = this.neigh.filter(n => n.dev !== dev || n.state === 'PERM');
  };
  P.netArpText = function () {
    let s = 'IP address       HW type     Flags       HW address            Mask     Device\n';
    for (const n of this.neigh) {
      const fl = n.state === 'PERM' ? 0x6 : (n.state === 'REACHABLE' || n.state === 'STALE') ? 0x2 : 0x0;
      s += `${ipToStr(n.ip).padEnd(17)}0x1         0x${fl.toString(16).padEnd(10)}${macStr(n.mac)}     *        ${n.dev.name}\n`;
    }
    return s;
  };

  // ---- routing -------------------------------------------------------------------------------
  // Keep the kernel (connected-subnet) routes in step with an interface.
  P.syncRoutes = function (dev) {
    const want = dev.up && dev.addr && !dev.loopback;
    this.routes = this.routes.filter(r => !(r.kernel && r.dev === dev));
    if (!dev.up || !dev.addr) {
      this.routes = this.routes.filter(r => r.dev !== dev);
      if (!dev.up) this.neighFlush(dev);
    }
    if (want) {
      const net = (dev.addr & dev.mask) >>> 0;
      this.routes.unshift({ dev, dst: net, mask: dev.mask, gw: 0, flags: RTF.UP, metric: 0, kernel: true });
    }
  };
  // -> { dev, gw, src, local, bcast } | throws ENETUNREACH
  P.routeOutput = function (dst, o = {}) {
    const bind = o.bindDev ? this.devByIndex(o.bindDev) : null;
    if (o.bindDev && !bind) fail(E.ENODEV);
    if (this.isLocalAddr(dst) && (!bind || bind.loopback || bind.addr === dst)) {
      return { dev: this.lo, gw: 0, src: dst, local: true };
    }
    if (dst === BCAST || isMulticast(dst)) {
      let dev = bind || (isMulticast(dst) && o.mcastIf ? this.devByIndex(o.mcastIf) : null);
      if (!dev && o.src) dev = this.ifaces.find(d => d.up && d.addr === o.src && !d.loopback);
      if (!dev) {
        const r = this.fibLookup(dst, null);
        if (r) dev = r.dev;
      }
      if (!dev || !dev.up) { this.snmp.Ip.OutNoRoutes++; fail(E.ENETUNREACH); }
      return { dev, gw: 0, src: dev.addr, bcast: dst === BCAST, mcast: isMulticast(dst) };
    }
    if (o.dontroute) {
      const dev = this.ifaces.find(d => d.up && !d.loopback && d.addr && ((d.addr ^ dst) & d.mask) === 0);
      if (!dev) fail(E.ENETUNREACH);
      return { dev, gw: 0, src: dev.addr, bcast: dst === dev.bcast };
    }
    const r = this.fibLookup(dst, bind);
    if (!r) { this.snmp.Ip.OutNoRoutes++; fail(E.ENETUNREACH); }
    if (r.flags & RTF.REJECT) fail(E.EHOSTUNREACH);
    const dev = r.dev;
    const src = dev.addr || (this.ifaces.find(d => d.up && d.addr && !d.loopback)?.addr ?? 0);
    return { dev, gw: (r.flags & RTF.GATEWAY) ? r.gw : 0, src, bcast: dev.bcast !== 0 && dst === dev.bcast };
  };
  P.fibLookup = function (dst, bind) {
    let best = null;
    for (const r of this.routes) {
      if (!r.dev.up) continue;
      if (bind && r.dev !== bind) continue;
      if (((dst ^ r.dst) & r.mask) !== 0) continue;
      if (!best || (r.mask >>> 0) > (best.mask >>> 0) || (r.mask === best.mask && r.metric < best.metric)) best = r;
    }
    if (!best && bind && bind.up && !bind.loopback) return { dev: bind, gw: 0, flags: RTF.UP, mask: 0 };
    return best;
  };
  P.netRouteText = function () {
    let s = 'Iface\tDestination\tGateway \tFlags\tRefCnt\tUse\tMetric\tMask\t\tMTU\tWindow\tIRTT                                                       \n';
    const sorted = [...this.routes].sort((a, b) => (a.dst - b.dst) || (b.mask - a.mask) || (a.metric - b.metric));
    for (const r of sorted) {
      s += `${r.dev.name}\t${hexLE(r.dst)}\t${hexLE(r.gw)}\t${r.flags.toString(16).toUpperCase().padStart(4, '0')}\t0\t0\t${r.metric}\t${hexLE(r.mask)}\t0\t0\t0                                                                            \n`;
    }
    return s;
  };

  // ---- IPv4 ---------------------------------------------------------------------------------------
  P.nextIpId = function () { this.ipId = (this.ipId + 1) & 0xffff; return this.ipId; };
  P.ipHeader = function (len, id, frag, ttl, proto, src, dst, tos = 0) {
    const h = new Uint8Array(20);
    h[0] = 0x45; h[1] = tos; wr16(h, 2, len); wr16(h, 4, id); wr16(h, 6, frag);
    h[8] = ttl; h[9] = proto; wr32(h, 12, src); wr32(h, 16, dst);
    wr16(h, 10, csum(h, 0, 20));
    return h;
  };
  // Send a transport payload. o: { src, dst, proto, ttl, tos, df, rt, sk }
  P.ipOutput = function (payload, o) {
    const rt = o.rt || this.routeOutput(o.dst, o);
    const dev = rt.dev;
    if (!dev.up) fail(E.ENETDOWN);
    const src = o.src || rt.src;
    let ttl = o.ttl;
    if (ttl === undefined || ttl < 0) ttl = isMulticast(o.dst) ? (o.mcastTtl ?? 1) : this.netSysctl.ip_default_ttl;
    const total = 20 + payload.length;
    if (total > 65535) fail(E.EMSGSIZE);
    this.snmp.Ip.OutRequests++;
    if (total <= dev.mtu) {
      const pkt = new Uint8Array(total);
      pkt.set(this.ipHeader(total, o.df ? 0 : this.nextIpId(), o.df ? 0x4000 : 0, ttl, o.proto, src, o.dst, o.tos || 0), 0);
      pkt.set(payload, 20);
      this.ipSendOnDev(rt, o.dst, pkt);
      return;
    }
    if (o.df) fail(E.EMSGSIZE);
    // fragment
    const id = this.nextIpId();
    const max = (dev.mtu - 20) & ~7;
    for (let off = 0; off < payload.length; off += max) {
      const part = payload.subarray(off, Math.min(payload.length, off + max));
      const more = off + part.length < payload.length;
      const pkt = new Uint8Array(20 + part.length);
      pkt.set(this.ipHeader(pkt.length, id, (more ? 0x2000 : 0) | (off >> 3), ttl, o.proto, src, o.dst, o.tos || 0), 0);
      pkt.set(part, 20);
      this.snmp.Ip.FragCreates++;
      this.ipSendOnDev(rt, o.dst, pkt);
    }
    this.snmp.Ip.FragOKs++;
  };
  P.ipSendOnDev = function (rt, dst, pkt) {
    const dev = rt.dev;
    if (dev.loopback) {
      const f = new Uint8Array(14 + pkt.length);
      wr16(f, 12, ETH_P_IP); f.set(pkt, 14);
      this.devXmit(dev, f);
      return;
    }
    if (rt.bcast || dst === BCAST) {
      this.netQ.push([dev, pkt.slice(), 'bcast']); this.netRaise();
      return this.devXmit(dev, this.etherFrame(dev, MAC_BCAST, ETH_P_IP, pkt));
    }
    if (isMulticast(dst)) {
      const m = Uint8Array.of(1, 0, 0x5e, (dst >>> 16) & 0x7f, (dst >>> 8) & 255, dst & 255);
      if ((dev.mcast.has(dst) || dst === 0xe0000001) && rt.mcastLoop !== false) { this.netQ.push([dev, pkt.slice(), 'mcast']); this.netRaise(); }
      return this.devXmit(dev, this.etherFrame(dev, m, ETH_P_IP, pkt));
    }
    if (dev.flags & IFF.NOARP) return this.devXmit(dev, this.etherFrame(dev, MAC_BCAST, ETH_P_IP, pkt));
    this.neighOutput(dev, rt.gw || dst, pkt);
  };

  P.ipInput = function (dev, pkt, pkttype) {
    this.snmp.Ip.InReceives++;
    if (pkt.length < 20 || (pkt[0] >> 4) !== 4) { this.snmp.Ip.InHdrErrors++; return; }
    const ihl = (pkt[0] & 15) * 4;
    const total = rd16(pkt, 2);
    if (ihl < 20 || total < ihl || total > pkt.length || csum(pkt, 0, ihl) !== 0) { this.snmp.Ip.InHdrErrors++; dev.stats.rxErr++; return; }
    pkt = pkt.subarray(0, total);
    const src = rd32(pkt, 12), dst = rd32(pkt, 16);
    let cast = 'local';
    if (dst === BCAST || (dev.bcast && dst === dev.bcast)) cast = 'bcast';
    else if (isMulticast(dst)) {
      if (!(dst === 0xe0000001 || dev.mcast.has(dst))) return;
      cast = 'mcast';
    } else if (!(this.isLocalAddr(dst) || (dev.loopback && isLoopback(dst)))) {
      this.snmp.Ip.InAddrErrors++;
      return;                                           // not ours; forwarding is off
    }
    if (isMulticast(src) || (src === BCAST)) return;
    const frag = rd16(pkt, 6);
    if (frag & 0x3fff) {
      pkt = this.ipReassemble(pkt, src, dst, frag);
      if (!pkt) return;
    }
    this.ipLocalDeliver(dev, pkt, cast);
  };
  P.ipReassemble = function (pkt, src, dst, frag) {
    this.snmp.Ip.ReasmReqds++;
    const ihl = (pkt[0] & 15) * 4;
    const key = `${src}:${dst}:${rd16(pkt, 4)}:${pkt[9]}`;
    let q = this.frags.get(key);
    if (!q) {
      q = { parts: [], total: -1, hdr: pkt.slice(0, ihl) };
      this.fragArm(key, q, 30000);
      this.frags.set(key, q);
    }
    const off = (frag & 0x1fff) * 8;
    const data = pkt.slice(ihl);
    if (!(frag & 0x2000)) q.total = off + data.length;
    if (off === 0) q.hdr = pkt.slice(0, ihl);
    q.parts.push([off, data]);
    if (q.total < 0) return null;
    q.parts.sort((a, b) => a[0] - b[0]);
    let have = 0;
    for (const [o, d] of q.parts) { if (o > have) return null; have = Math.max(have, o + d.length); }
    if (have < q.total) return null;
    clearTimeout(q.timer);
    this.frags.delete(key);
    if (q.hdr.length + q.total > 65535) { this.snmp.Ip.ReasmFails++; return null; }
    const out = new Uint8Array(q.hdr.length + q.total);
    out.set(q.hdr, 0);
    for (const [o, d] of q.parts) out.set(d.subarray(0, Math.min(d.length, q.total - o)), q.hdr.length + o);
    wr16(out, 2, out.length); wr16(out, 6, 0); wr16(out, 10, 0);
    wr16(out, 10, csum(out, 0, q.hdr.length));
    this.snmp.Ip.ReasmOKs++;
    return out;
  };
  P.fragArm = function (key, q, ms) {
    q.due = this.uptimeMs() + ms;
    hide(q, 'timer', this.setTimeout(() => { if (this.frags.get(key) === q) { this.frags.delete(key); this.snmp.Ip.ReasmFails++; } }, Math.max(0, ms)));
  };
  P.ipLocalDeliver = function (dev, pkt, cast = 'local') {
    const ihl = (pkt[0] & 15) * 4;
    const proto = pkt[9];
    const src = rd32(pkt, 12), dst = rd32(pkt, 16);
    const info = { dev, src, dst, ttl: pkt[8], tos: pkt[1], cast, hdr: pkt.subarray(0, ihl), pkt };
    let raw = false;
    for (const s of this.rawSocks) {
      if (s.proto !== proto) continue;
      if (s.laddr && s.laddr !== dst) continue;
      if (s.connected && s.raddr !== src) continue;
      if (s.o.bindDev && s.o.bindDev !== dev.index) continue;
      if (proto === IPPROTO_ICMP && pkt.length > ihl && (s.o.icmpFilter >>> (pkt[ihl] & 31)) & 1 && pkt[ihl] < 32) continue;
      raw = true;
      this.sockQueue(s, { data: pkt.slice(), src, port: 0, dst, ifindex: dev.index, ttl: pkt[8], tos: pkt[1] });
    }
    const payload = pkt.subarray(ihl);
    this.snmp.Ip.InDelivers++;
    if (proto === IPPROTO_ICMP) this.icmpInput(payload, info);
    else if (proto === IPPROTO_UDP) this.udpInput(payload, info);
    else if (proto === IPPROTO_TCP) { if (cast === 'local') this.tcpInput(payload, info); }
    else if (!raw) {
      this.snmp.Ip.InUnknownProtos++;
      if (cast === 'local') this.icmpSendError(pkt, 3, 2, dev);
    }
  };

  // Queue a datagram on a socket, within its receive buffer.
  P.sockQueue = function (s, m) {
    const size = m.data.length + 256;
    if (s.rxBytes + size > s.o.rcvbuf) { s.drops++; if (s.proto === IPPROTO_UDP || s.type === SOCK_DGRAM) this.snmp.Udp.RcvbufErrors++; return false; }
    m.size = size;
    s.rxq.push(m);
    s.rxBytes += size;
    s.wake();
    return true;
  };

  // ---- ICMP -----------------------------------------------------------------------------------
  P.icmpInput = function (b, info) {
    this.snmp.Icmp.InMsgs++;
    if (b.length < 8 || csum(b, 0, b.length) !== 0) { this.snmp.Icmp.InErrors++; return; }
    const type = b[0], code = b[1];
    if (type === 8) {
      this.snmp.Icmp.InEchos++;
      if (this.netSysctl.icmp_echo_ignore_all) return;
      if (info.cast !== 'local' && this.netSysctl.icmp_echo_ignore_broadcasts) return;
      const r = b.slice();
      r[0] = 0; r[2] = r[3] = 0;
      wr16(r, 2, csum(r, 0, r.length));
      const src = info.cast === 'local' ? info.dst : info.dev.addr;
      try {
        this.ipOutput(r, { src, dst: info.src, proto: IPPROTO_ICMP, tos: info.tos });
        this.snmp.Icmp.OutMsgs++; this.snmp.Icmp.OutEchoReps++;
      } catch {}
      return;
    }
    if (type === 0) {
      this.snmp.Icmp.InEchoReps++;
      const id = rd16(b, 4);
      for (const s of this.pingSocks) {
        if (s.lport !== id) continue;
        if (s.laddr && s.laddr !== info.dst) continue;
        if (s.connected && s.raddr !== info.src) continue;
        this.sockQueue(s, { data: b.slice(), src: info.src, port: 0, dst: info.dst, ifindex: info.dev.index, ttl: info.ttl, tos: info.tos });
      }
      return;
    }
    if (type === 3 || type === 11 || type === 4 || type === 12) {
      if (type === 3) this.snmp.Icmp.InDestUnreachs++;
      if (type === 11) this.snmp.Icmp.InTimeExcds++;
      if (b.length < 8 + 20) return;
      const inner = b.subarray(8);
      const ihl = (inner[0] & 15) * 4;
      if (inner.length < ihl + 8) return;
      const err = icmpErrno(type, code);
      const e = { err, type, code, from: info.src, isrc: rd32(inner, 12), idst: rd32(inner, 16), proto: inner[9], l4: inner.subarray(ihl), fatal: type === 3 && code !== 4 };
      if (e.proto === IPPROTO_UDP) this.udpErr(e);
      else if (e.proto === IPPROTO_TCP) this.tcpErr?.(e);
      else if (e.proto === IPPROTO_ICMP) this.pingErr(e);
    }
  };
  // Send an ICMP error about `orig` (a full IP packet we received or failed to send).
  P.icmpSendError = function (orig, type, code, dev) {
    if (orig.length < 20) return;
    const ihl = (orig[0] & 15) * 4;
    const osrc = rd32(orig, 12), odst = rd32(orig, 16);
    if (rd16(orig, 6) & 0x1fff) return;                         // not the first fragment
    if (osrc === 0 || isMulticast(odst) || odst === BCAST || isMulticast(osrc)) return;
    if (orig[9] === IPPROTO_ICMP && orig.length > ihl && ![0, 8, 13, 14].includes(orig[ihl])) return;
    const take = Math.min(orig.length, 548);
    const m = new Uint8Array(8 + take);
    m[0] = type; m[1] = code;
    m.set(orig.subarray(0, take), 8);
    wr16(m, 2, csum(m, 0, m.length));
    const src = this.isLocalAddr(odst) ? odst : (dev && dev.addr) || this.routeSrcFor(osrc);
    this.snmp.Icmp.OutMsgs++;
    if (type === 3) this.snmp.Icmp.OutDestUnreachs++;
    try { this.ipOutput(m, { src, dst: osrc, proto: IPPROTO_ICMP, tos: 0xc0 }); } catch {}
  };
  P.routeSrcFor = function (dst) { try { return this.routeOutput(dst).src; } catch { return 0; } };
  P.pingErr = function (e) {
    const id = rd16(e.l4, 4);
    for (const s of this.pingSocks) {
      if (s.lport !== id || (s.laddr && s.laddr !== e.isrc)) continue;
      if (s.o.recverr || (s.connected && e.fatal)) { s.err = e.err; s.wake(); }
    }
  };

  // ---- UDP ---------------------------------------------------------------------------------------
  P.udpLookup = function (src, sport, dst, dport, dev, cast) {
    const out = [];
    let best = null, bestScore = -1;
    for (const s of this.udpSocks) {
      if (s.lport !== dport) continue;
      let score = 0;
      if (s.laddr) { if (s.laddr !== dst) continue; score += 4; }
      if (s.connected) { if (s.raddr !== src || s.rport !== sport) continue; score += 4; }
      if (s.o.bindDev) { if (s.o.bindDev !== dev.index) continue; score += 2; }
      if (cast !== 'local') out.push(s);
      else if (score > bestScore) { best = s; bestScore = score; }
    }
    return cast === 'local' ? (best ? [best] : []) : out;
  };
  P.udpInput = function (b, info) {
    if (b.length < 8) { this.snmp.Udp.InErrors++; return; }
    const sport = rd16(b, 0), dport = rd16(b, 2), len = rd16(b, 4), ck = rd16(b, 6);
    if (len < 8 || len > b.length) { this.snmp.Udp.InErrors++; return; }
    b = b.subarray(0, len);
    if (ck !== 0 && !info.dev.loopback && csumFold(csumPartial(b, 0, len, pseudoSum(info.src, info.dst, IPPROTO_UDP, len))) !== 0) { this.snmp.Udp.InErrors++; return; }
    const socks = this.udpLookup(info.src, sport, info.dst, dport, info.dev, info.cast);
    const svc = !socks.length && info.cast === 'local' ? this.udpServices?.get(dport) : null;
    if (svc) { this.snmp.Udp.InDatagrams++; this.udpServe(svc, b.slice(8), info, sport, dport); return; }
    if (!socks.length) {
      this.snmp.Udp.NoPorts++;
      if (info.cast === 'local') this.icmpSendError(info.pkt, 3, 3, info.dev);
      return;
    }
    this.snmp.Udp.InDatagrams++;
    const data = b.slice(8);
    for (const s of socks) this.sockQueue(s, { data: socks.length > 1 ? data.slice() : data, src: info.src, port: sport, dst: info.dst, ifindex: info.dev.index, ttl: info.ttl, tos: info.tos });
  };
  // A service written in JS that answers datagrams on a local port nothing
  // has bound (k.udpServices: port -> fn(data, {src, sport}) -> reply bytes).
  // The host uses it for the training console; a real socket on the same
  // port always wins.
  P.udpServe = function (svc, data, info, sport, dport) {
    let reply;
    try { reply = svc(data, { src: info.src, sport }); } catch { return; }
    if (!reply?.length) return;
    const from = { lport: dport, laddr: info.dst,
      o: { bindDev: 0, dontroute: false, mcastIf: 0, broadcast: false, ttl: 64, mcastTtl: 1, tos: 0 } };
    this.setTimeout(() => {
      try { this.udpSend(from, reply, info.src, sport); } catch { /* no route back */ }
      this.schedule();
    }, 0);
  };
  P.udpErr = function (e) {
    const sport = rd16(e.l4, 0), dport = rd16(e.l4, 2);
    for (const s of this.udpSocks) {
      if (s.lport !== sport || (s.laddr && s.laddr !== e.isrc)) continue;
      if (s.connected && (s.raddr !== e.idst || s.rport !== dport)) continue;
      // Like Linux: only connected sockets (or IP_RECVERR) see the error
      if (s.o.recverr || (s.connected && e.fatal)) { s.err = e.err; s.wake(); }
    }
  };
  P.udpSend = function (s, data, dst, dport) {
    if (data.length > 65507) fail(E.EMSGSIZE);
    if (!s.lport) this.inetAutobind(s);
    const rt = this.routeOutput(dst, { bindDev: s.o.bindDev, dontroute: s.o.dontroute, src: s.laddr, mcastIf: s.o.mcastIf });
    if ((rt.bcast || dst === BCAST) && !s.o.broadcast) fail(E.EACCES);
    const src = s.laddr || rt.src;
    const len = 8 + data.length;
    const u = new Uint8Array(len);
    wr16(u, 0, s.lport); wr16(u, 2, dport); wr16(u, 4, len);
    u.set(data, 8);
    let c = csumFold(csumPartial(u, 0, len, pseudoSum(src, dst, IPPROTO_UDP, len)));
    wr16(u, 6, c === 0 ? 0xffff : c);
    this.ipOutput(u, { src, dst, proto: IPPROTO_UDP, ttl: isMulticast(dst) ? s.o.mcastTtl : s.o.ttl, tos: s.o.tos, rt, df: false });
    this.snmp.Udp.OutDatagrams++;
    return data.length;
  };

  // ---- ports ---------------------------------------------------------------------------------------
  P.portTable = function (s) {
    if (s.proto === IPPROTO_TCP && s.type === 1) return this.tcpSocks;
    if (s.type === SOCK_DGRAM && s.proto === IPPROTO_ICMP) return this.pingSocks;
    return this.udpSocks;
  };
  P.portInUse = function (s, port, addr) {
    for (const o of this.portTable(s)) {
      if (o === s || o.lport !== port) continue;
      if (o.laddr && addr && o.laddr !== addr) continue;
      if (s.o.bindDev && o.o.bindDev && s.o.bindDev !== o.o.bindDev) continue;
      if (s.o.reuseport && o.o.reuseport && o.uid === s.uid) continue;
      if (s.type === 1) {
        if (o.tcpState === 'TIME_WAIT' || (s.o.reuseaddr && o.o.reuseaddr && o.tcpState !== 'LISTEN')) continue;
        if (o.child) continue;                       // accepted connections share the listener's port
      } else if (s.o.reuseaddr && o.o.reuseaddr) continue;
      return true;
    }
    return false;
  };
  P.inetAutobind = function (s) {
    const [lo, hi] = this.netSysctl.ip_local_port_range;
    const n = hi - lo + 1;
    let p = lo + Math.floor(Math.random() * n);
    for (let i = 0; i < n; i++, p = p >= hi ? lo : p + 1) {
      if (!this.portInUse(s, p, s.laddr)) { s.lport = p; return p; }
    }
    fail(E.EAGAIN);
  };

  // ---- /proc/net ------------------------------------------------------------------------------------
  P.netDevText = function () {
    let s = 'Inter-|   Receive                                                |  Transmit\n' +
      ' face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed\n';
    for (const i of this.ifaces) {
      const t = i.stats;
      s += `${i.name.padStart(6)}: ${String(t.rxB).padStart(7)} ${String(t.rxP).padStart(7)} ${String(t.rxErr).padStart(4)} ${String(t.rxDrop).padStart(4)}    0     0          0 ${String(t.rxMcast).padStart(9)} ${String(t.txB).padStart(8)} ${String(t.txP).padStart(7)} ${String(t.txErr).padStart(4)} ${String(t.txDrop).padStart(4)}    0     0 ${String(t.txCarrier).padStart(7)}          0\n`;
    }
    return s;
  };
  const sockLine = (k, s, i, state, txq, rxq, extra) => {
    const sl = String(i).padStart(4);
    return `${sl}: ${hexLE(s.laddr)}:${s.lport.toString(16).toUpperCase().padStart(4, '0')} ${hexLE(s.raddr)}:${s.rport.toString(16).toUpperCase().padStart(4, '0')} ${state.toString(16).toUpperCase().padStart(2, '0')} ${txq.toString(16).toUpperCase().padStart(8, '0')}:${rxq.toString(16).toUpperCase().padStart(8, '0')} 00:00000000 00000000 ${String(s.uid).padStart(5)} ${String(0).padStart(8)} ${s.ino}${extra}\n`;
  };
  P.netUdpText = function (raw = false) {
    let out = raw
      ? '   sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode ref pointer drops\n'
      : '   sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode ref pointer drops             \n';
    let i = 0;
    const set = raw ? this.rawSocks : this.udpSocks;
    for (const s of set) {
      const view = raw ? { ...s, lport: s.proto, rport: 0, laddr: s.laddr, raddr: s.raddr, uid: s.uid, ino: s.ino } : s;
      out += ' ' + sockLine(this, view, i++, s.connected ? 1 : 7, 0, s.rxBytes, ` 2 0000000000000000 ${s.drops}`);
    }
    return out;
  };
  P.netTcpText = function () {
    let out = '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode                                                     \n';
    let i = 0;
    const st = { ESTABLISHED: 1, SYN_SENT: 2, SYN_RECV: 3, FIN_WAIT1: 4, FIN_WAIT2: 5, TIME_WAIT: 6, CLOSED: 7, CLOSE_WAIT: 8, LAST_ACK: 9, LISTEN: 10, CLOSING: 11 };
    for (const s of this.tcpSocks) {
      if (s.tcpState === 'CLOSED' && !s.lport) continue;
      const tx = s.sndq ? s.sndq.length : 0;
      const rx = s.tcpState === 'LISTEN' ? s.acceptQ.length : (s.rcvq ? s.rcvq.length : 0);
      const view = s.hasFile ? s : { laddr: s.laddr, lport: s.lport, raddr: s.raddr, rport: s.rport, uid: 0, ino: 0 };
      out += sockLine(this, view, i++, st[s.tcpState] ?? 7, tx, rx, ' 1 0000000000000000 100 0 0 10 0');
    }
    return out;
  };
  P.netSnmpText = function () {
    let s = '';
    const ip = { Forwarding: 2, DefaultTTL: this.netSysctl.ip_default_ttl, ...this.snmp.Ip };
    for (const [name, o] of [['Ip', ip], ['Icmp', this.snmp.Icmp], ['Tcp', { RtoAlgorithm: 1, RtoMin: 200, RtoMax: 120000, MaxConn: -1, ...this.snmp.Tcp, CurrEstab: [...this.tcpSocks].filter(x => x.tcpState === 'ESTABLISHED' || x.tcpState === 'CLOSE_WAIT').length }], ['Udp', this.snmp.Udp]]) {
      s += `${name}: ${Object.keys(o).join(' ')}\n${name}: ${Object.values(o).join(' ')}\n`;
    }
    return s;
  };
  P.netPacketText = function () {
    let s = 'sk               RefCnt Type Proto  Iface R Rmem   User   Inode\n';
    for (const x of this.pktSocks) s += `0000000000000000 3      ${String(x.type).padEnd(4)} ${x.proto.toString(16).padStart(4, '0')}   ${String(x.ifindex || 0).padEnd(5)} 1 ${String(x.rxBytes).padEnd(6)} ${String(x.uid).padEnd(6)} ${x.ino}\n`;
    return s;
  };
}

function ipToStr(n) { return `${n >>> 24}.${(n >>> 16) & 255}.${(n >>> 8) & 255}.${n & 255}`; }

// RFC 1122 / Linux icmp_err_convert
function icmpErrno(type, code) {
  if (type === 3) {
    return [E.ENETUNREACH, E.EHOSTUNREACH, E.ENOPROTOOPT, E.ECONNREFUSED, E.EMSGSIZE, E.EOPNOTSUPP,
      E.ENETUNREACH, E.EHOSTDOWN, E.ENONET, E.ENETUNREACH, E.EHOSTUNREACH, E.ENETUNREACH,
      E.EHOSTUNREACH, E.EHOSTUNREACH, E.EHOSTUNREACH, E.EHOSTUNREACH][code] ?? E.EHOSTUNREACH;
  }
  if (type === 11) return E.EHOSTUNREACH;
  if (type === 12) return E.EPROTO;
  return E.EHOSTUNREACH;
}

export { PACKET_HOST, PACKET_OUTGOING, ARPHRD_ETHER, ARPHRD_LOOPBACK, AF_INET, AF_PACKET, SOCK_RAW, SOCK_PACKET, ETH_P_ALL };
