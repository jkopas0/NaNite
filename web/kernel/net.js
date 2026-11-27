// Socket system calls and network ioctls. AF_INET (TCP, UDP, raw IP and
// ICMP "ping" sockets) and AF_PACKET (SOCK_RAW/SOCK_DGRAM, plus the old
// SOCK_PACKET that udhcpc's arping uses). The protocols are in inet.js
// and tcp.js.
import { E, O, S } from './constants.js';
import { fail, Inode } from './vfs.js';
import { OpenFile } from './files.js';
import { installInet, Sock } from './inet.js';
import { installTcp } from './tcp.js';
import {
  AF_UNIX, AF_INET, AF_INET6, AF_PACKET, SOCK_STREAM, SOCK_DGRAM, SOCK_RAW, SOCK_PACKET,
  IPPROTO_ICMP, IPPROTO_TCP, IPPROTO_UDP, IPPROTO_RAW, ETH_P_ALL, IFF, RTF, BCAST,
  rd16, rd32, wr16, wr32, csum, isMulticast,
} from './netutil.js';

const MSG = { OOB: 1, PEEK: 2, DONTROUTE: 4, CTRUNC: 8, TRUNC: 0x20, DONTWAIT: 0x40, WAITALL: 0x100, ERRQUEUE: 0x2000, NOSIGNAL: 0x4000 };
const SOL_SOCKET = 1, SOL_IP = 0, SOL_TCP = 6, SOL_RAW = 255, SOL_PACKET = 263;
const POLL_NVAL = 0x20;

export function installNet(K) {
  installInet(K);
  installTcp(K);
  const P = K.prototype;

  const sockOps = {
    read(k, p, f, len) {
      const r = k.sockRecv(p, f, len, 0);
      return r && r.data ? r.data : r;
    },
    write(k, p, f, b) { return k.sockSend(p, f, b, 0, null); },
    poll(k, p, f) { return { mask: k.sockPoll(f.sk), queues: [f.sk.wq] }; },
    ioctl(k, p, f, req, arg) { return k.sockIoctl(p, f, req >>> 0, arg >>> 0); },
    close(k, f) { k.sockRelease(f.sk); },
  };

  // ---- sockaddr helpers -----------------------------------------------------------------------
  const readIn = (p, addr, len) => {
    if (len < 2) fail(E.EINVAL);
    const fam = p.u16(addr);
    if (fam !== AF_INET && fam !== 0) fail(E.EAFNOSUPPORT);
    if (len < 16) fail(E.EINVAL);
    const b = p.view(addr, 8);
    return { fam, ip: rd32(b, 4), port: rd16(b, 2) };
  };
  const writeAddr = (p, addr, lenp, bytes) => {
    if (!addr || !lenp) return;
    const cap = p.u32(lenp);
    if ((cap | 0) < 0) fail(E.EINVAL);
    p.writeBytes(addr, bytes.subarray(0, Math.min(cap, bytes.length)));
    p.w32(lenp, bytes.length);
  };
  const sinBytes = (ip, port) => {
    const b = new Uint8Array(16);
    b[0] = AF_INET; wr16(b, 2, port); wr32(b, 4, ip);
    return b;
  };
  P.sllBytes = function (ll) {
    const b = new Uint8Array(20);
    b[0] = AF_PACKET; wr16(b, 2, ll.proto);
    new DataView(b.buffer).setInt32(4, ll.ifindex, true);
    b[8] = ll.hatype & 255; b[9] = ll.hatype >> 8; b[10] = ll.pkttype; b[11] = 6;
    b.set(ll.addr.subarray(0, 6), 12);
    return b;
  };
  const sockPktBytes = (k, ll) => {
    const b = new Uint8Array(16);
    b[0] = AF_PACKET;
    const name = k.devByIndex(ll.ifindex)?.name || '';
    for (let i = 0; i < Math.min(14, name.length); i++) b[2 + i] = name.charCodeAt(i);
    return b;
  };
  P.srcAddrBytes = function (s, m) {
    if (s.domain === AF_PACKET) return s.type === SOCK_PACKET ? sockPktBytes(this, m.ll) : this.sllBytes(m.ll);
    return sinBytes(m.src, m.port);
  };
  P.readLl = function (p, s, addr, len) {
    if (s.type === SOCK_PACKET) {
      const name = new TextDecoder().decode(p.view(addr + 2, Math.min(14, Math.max(0, len - 2)))).replace(/\0.*/s, '');
      const dev = this.devByName(name);
      if (!dev) fail(E.ENODEV);
      return { ifindex: dev.index, proto: s.proto };
    }
    if (len < 12) fail(E.EINVAL);
    const b = p.view(addr, Math.min(len, 20));
    if (rd16(new Uint8Array([b[1], b[0]]), 0) !== AF_PACKET) fail(E.EINVAL);
    const ifindex = new DataView(b.buffer, b.byteOffset).getInt32(4, true);
    return { ifindex, proto: rd16(b, 2), halen: b[11], addr: b.length >= 18 ? b.slice(12, 18) : null };
  };

  // ---- socket creation -------------------------------------------------------------------------
  P.sys_socket = function (p, domain, type, proto) {
    const t = type & 0xf;
    const ntohs = (v) => ((v & 0xff) << 8) | ((v >> 8) & 0xff);
    if (type & ~(0xf | O.NONBLOCK | O.CLOEXEC)) fail(E.EINVAL);
    let kind;
    if (domain === AF_INET) {
      if (t === SOCK_STREAM) { if (proto !== 0 && proto !== IPPROTO_TCP) fail(E.EPROTONOSUPPORT); proto = IPPROTO_TCP; kind = 'tcp'; }
      else if (t === SOCK_DGRAM) {
        if (proto === 0 || proto === IPPROTO_UDP) { proto = IPPROTO_UDP; kind = 'udp'; }
        else if (proto === IPPROTO_ICMP) {
          const [lo, hi] = this.netSysctl.ping_group_range;
          if (!(p.egid >= lo && p.egid <= hi) && !p.groups.some(g => g >= lo && g <= hi)) fail(E.EACCES);
          kind = 'ping';
        } else fail(E.EPROTONOSUPPORT);
      } else if (t === SOCK_RAW) {
        if (p.euid !== 0) fail(E.EPERM);
        if (proto <= 0 || proto > 255) fail(E.EPROTONOSUPPORT);
        kind = 'raw';
      } else fail(E.ESOCKTNOSUPPORT);
    } else if (domain === AF_PACKET) {
      if (p.euid !== 0) fail(E.EPERM);
      if (t !== SOCK_RAW && t !== SOCK_DGRAM && t !== SOCK_PACKET) fail(E.ESOCKTNOSUPPORT);
      proto = ntohs(proto & 0xffff);
      kind = 'packet';
    } else if (domain === AF_UNIX && this.unixSocket) {
      return this.unixSocket(p, type, proto);
    } else if (domain === AF_INET6) {
      fail(E.EAFNOSUPPORT);       // IPv4-only stack (as with ipv6.disable=1)
    } else fail(E.EAFNOSUPPORT);

    const s = new Sock(this, domain, t, proto, p.euid);
    s.kind = kind;
    s.hasFile = true;
    s.ifindex = 0;
    if (kind === 'tcp') this.tcpInit(s);
    if (kind === 'udp') this.udpSocks.add(s);
    if (kind === 'raw') this.rawSocks.add(s);
    if (kind === 'ping') this.pingSocks.add(s);
    if (kind === 'packet' && proto) this.pktSocks.add(s);
    return this.sockFd(p, s, type & (O.NONBLOCK | O.CLOEXEC));
  };
  P.sockFd = function (p, s, flags) {
    const ino = new Inode(this.sockfs, S.IFSOCK | 0o777, p.fsuid, p.fsgid);
    s.ino = ino.ino;
    const f = new OpenFile(ino, O.RDWR | (flags & O.NONBLOCK), `socket:[${ino.ino}]`, sockOps);
    f.sk = s;
    f.sock = { domain: s.domain, type: s.type, proto: s.proto };
    return this.newFd(p, f, flags & O.CLOEXEC);
  };
  P.sockOf = function (p, fd) {
    const f = p.getFile(fd);
    if (!f.sk && !f.unix) fail(E.ENOTSOCK);
    return f;
  };
  P.sockRelease = function (s) {
    if (s.kind === 'tcp') return this.tcpClose(s);
    s.hasFile = false;
    this.udpSocks.delete(s); this.rawSocks.delete(s); this.pingSocks.delete(s); this.pktSocks.delete(s);
    if (s.mcastJoined) for (const [dev, g] of s.mcastJoined) dev.mcast.delete(g);
    if (s.promiscDev) this.devPromisc(s.promiscDev, -1);
    s.rxq = []; s.rxBytes = 0;
  };
  P.sys_socketpair = function (p, domain) {
    if (domain === AF_UNIX && this.unixSocketpair) return this.unixSocketpair(...arguments);
    if (domain === AF_INET) fail(E.EOPNOTSUPP);
    fail(E.EAFNOSUPPORT);
  };

  // ---- bind / listen / accept / connect ---------------------------------------------------------
  P.sys_bind = function (p, fd, addr, len) {
    const f = this.sockOf(p, fd);
    if (f.unix) return this.unixBind(p, f, addr, len);
    const s = f.sk;
    addr >>>= 0;
    if (s.domain === AF_PACKET) {
      const ll = this.readLl(p, s, addr, len);
      if (ll.ifindex && !this.devByIndex(ll.ifindex)) fail(E.ENODEV);
      s.ifindex = ll.ifindex;
      if (s.type !== SOCK_PACKET && ll.proto) s.proto = ll.proto;
      if (s.proto) this.pktSocks.add(s); else this.pktSocks.delete(s);
      return 0;
    }
    const a = readIn(p, addr, len);
    if (a.fam === 0 && a.ip !== 0) fail(E.EAFNOSUPPORT);
    const ip = a.ip;
    if (ip !== 0 && !this.isLocalAddr(ip) && !(s.kind !== 'tcp' && (ip === BCAST || isMulticast(ip)))) fail(E.EADDRNOTAVAIL);
    if (s.kind === 'raw') { s.laddr = ip; return 0; }
    if (s.lport || (s.kind === 'tcp' && s.tcpState !== 'CLOSED')) fail(E.EINVAL);
    if (a.port && a.port < 1024 && p.euid !== 0 && s.kind !== 'ping') fail(E.EACCES);
    s.laddr = ip;
    if (!a.port) this.inetAutobind(s);
    else {
      if (this.portInUse(s, a.port, ip)) { s.laddr = 0; fail(E.EADDRINUSE); }
      s.lport = a.port;
    }
    s.boundExplicit = true;
    if (s.kind === 'tcp') this.tcpSocks.add(s);
    return 0;
  };
  P.sys_listen = function (p, fd, backlog) {
    const f = this.sockOf(p, fd);
    if (f.unix) return this.unixListen(p, f, backlog);
    const s = f.sk;
    if (s.kind !== 'tcp') fail(E.EOPNOTSUPP);
    if (s.tcpState === 'LISTEN') { s.backlog = Math.max(1, Math.min(backlog | 0, this.netSysctl.somaxconn)); return 0; }
    this.tcpListen(s, backlog | 0);
    return 0;
  };
  P.sys_accept4 = function (p, fd, addr, lenp, flags) {
    const f = this.sockOf(p, fd);
    if (f.unix) return this.unixAccept(p, f, addr, lenp, flags);
    const s = f.sk;
    if (flags & ~(O.NONBLOCK | O.CLOEXEC)) fail(E.EINVAL);
    if (s.kind !== 'tcp') fail(E.EOPNOTSUPP);
    if (s.tcpState !== 'LISTEN') fail(E.EINVAL);
    if (!s.acceptQ.length) {
      if (f.flags & O.NONBLOCK) fail(E.EAGAIN);
      return this.sockWait(p, s, s.o.rcvTimeo);
    }
    const c = s.acceptQ.shift();
    c.parent = null;
    c.hasFile = true;
    c.uid = p.euid;
    const nfd = this.sockFd(p, c, flags);
    writeAddr(p, addr >>> 0, lenp >>> 0, sinBytes(c.raddr, c.rport));
    return nfd;
  };
  P.sys_accept = function (p, fd, addr, lenp) { return this.sys_accept4(p, fd, addr, lenp, 0); };
  P.sys_connect = function (p, fd, addr, len) {
    const f = this.sockOf(p, fd);
    if (f.unix) return this.unixConnect(p, f, addr >>> 0, len);
    const s = f.sk;
    addr >>>= 0;
    if (s.domain === AF_PACKET) fail(E.EOPNOTSUPP);
    if (len >= 2 && p.u16(addr) === 0 && s.kind !== 'tcp') {      // AF_UNSPEC: dissolve the association
      s.connected = false; s.raddr = 0; s.rport = 0;
      if (!s.boundExplicit) s.laddr = 0;
      return 0;
    }
    const a = readIn(p, addr, len);
    if (a.fam !== AF_INET) fail(E.EAFNOSUPPORT);
    if (s.kind === 'tcp') return this.tcpConnectCall(p, f, s, a);
    const rt = this.routeOutput(a.ip, { bindDev: s.o.bindDev, dontroute: s.o.dontroute, src: s.laddr });
    if ((rt.bcast || a.ip === BCAST) && !s.o.broadcast) fail(E.EACCES);
    if (!s.laddr) s.laddr = rt.src;
    if (s.kind === 'udp' && !s.lport) this.inetAutobind(s);
    if (s.kind === 'ping' && !s.lport) this.inetAutobind(s);
    s.raddr = a.ip; s.rport = s.kind === 'udp' ? a.port : 0;
    s.connected = true;
    return 0;
  };
  P.tcpConnectCall = function (p, f, s, a) {
    const mine = p.sysState && p.sysState.connecting === s;
    const st = s.tcpState;
    if (mine) {
      if (st === 'SYN_SENT' || st === 'SYN_RECV') return this.sockWait(p, s, s.o.sndTimeo, true);
      if (st === 'CLOSED') { const e = s.err || E.ECONNREFUSED; s.err = 0; fail(e); }
      return 0;
    }
    if (st === 'SYN_SENT' || st === 'SYN_RECV') fail(E.EALREADY);
    if (st === 'LISTEN') fail(E.EINVAL);
    if (st !== 'CLOSED') fail(E.EISCONN);
    if (s.everConnected) fail(E.EISCONN);
    if (a.ip === BCAST || isMulticast(a.ip)) fail(E.ENETUNREACH);
    if (!a.port) fail(E.ECONNREFUSED);
    s.err = 0;
    this.tcpConnect(s, a.ip, a.port);
    if (f.flags & O.NONBLOCK) fail(E.EINPROGRESS);
    p.sysState = { connecting: s };
    return this.sockWait(p, s, s.o.sndTimeo, true);
  };
  // Sleep on a socket's wait queue, honouring SO_RCVTIMEO/SO_SNDTIMEO.
  P.sockWait = function (p, s, timeoutMs = 0, noRestart = false) {
    if (timeoutMs > 0) {
      p.sysState ||= {};
      if (p.sysState.deadline === undefined) p.sysState.deadline = this.uptimeMs() + timeoutMs;
      const left = p.sysState.deadline - this.uptimeMs();
      if (left <= 0) fail(p.sysState.connecting ? E.EINPROGRESS : E.EAGAIN);
      return this.block([s.wq], left, true);
    }
    return this.block([s.wq], -1, noRestart);
  };

  P.sys_getsockname = function (p, fd, addr, lenp) {
    const f = this.sockOf(p, fd);
    if (f.unix) return this.unixGetsockname(p, f, addr, lenp);
    const s = f.sk;
    if (s.domain === AF_PACKET) {
      const dev = this.devByIndex(s.ifindex);
      const ll = { ifindex: s.ifindex, proto: s.proto, hatype: dev ? dev.type : 0, pkttype: 0, addr: dev ? dev.mac : new Uint8Array(6) };
      writeAddr(p, addr >>> 0, lenp >>> 0, s.type === SOCK_PACKET ? sockPktBytes(this, ll) : this.sllBytes(ll));
      return 0;
    }
    writeAddr(p, addr >>> 0, lenp >>> 0, sinBytes(s.laddr, s.kind === 'raw' ? 0 : s.lport));
    return 0;
  };
  P.sys_getpeername = function (p, fd, addr, lenp) {
    const f = this.sockOf(p, fd);
    if (f.unix) return this.unixGetpeername ? this.unixGetpeername(p, f, addr, lenp) : -E.ENOTCONN;
    const s = f.sk;
    if (s.kind === 'tcp' ? !['ESTABLISHED', 'CLOSE_WAIT', 'FIN_WAIT1', 'FIN_WAIT2', 'CLOSING', 'LAST_ACK', 'TIME_WAIT', 'SYN_RECV'].includes(s.tcpState) : !s.connected) fail(E.ENOTCONN);
    writeAddr(p, addr >>> 0, lenp >>> 0, sinBytes(s.raddr, s.rport));
    return 0;
  };

  // ---- data transfer --------------------------------------------------------------------------------
  // -> { data, full, src, port, ll, m } | Block
  P.sockRecv = function (p, f, len, flags) {
    const s = f.sk;
    const nonblock = (flags & MSG.DONTWAIT) || (f.flags & O.NONBLOCK);
    if (flags & MSG.ERRQUEUE) fail(E.EAGAIN);
    if (s.kind === 'tcp') {
      const r = this.tcpRecv(p, s, len, flags, nonblock);
      if (!(r instanceof Uint8Array)) return r;
      return { data: r, full: r.length, src: s.raddr, port: s.rport, m: null };
    }
    if (s.rxq.length) {
      const m = (flags & MSG.PEEK) ? s.rxq[0] : s.rxq.shift();
      if (!(flags & MSG.PEEK)) s.rxBytes -= m.size;
      return { data: m.data.subarray(0, len), full: m.data.length, src: m.src, port: m.port, ll: m.ll, m };
    }
    if (s.err) { const e = s.err; s.err = 0; fail(e); }
    if (s.shutRd) return { data: new Uint8Array(0), full: 0, src: 0, port: 0, m: null };
    if (nonblock) fail(E.EAGAIN);
    return this.sockWait(p, s, s.o.rcvTimeo);
  };
  // dst: { ip, port } | { ll } | null
  P.sockSend = function (p, f, data, flags, dst) {
    const s = f.sk;
    const nonblock = (flags & MSG.DONTWAIT) || (f.flags & O.NONBLOCK);
    if (s.kind === 'tcp') return this.tcpSend(p, s, data, flags, nonblock);
    if (s.err) { const e = s.err; s.err = 0; fail(e); }
    if (s.shutWr) { if (!(flags & MSG.NOSIGNAL)) this.sendSignal(p, 13); fail(E.EPIPE); }
    if (s.kind === 'packet') return this.packetSend(s, data, dst && dst.ll ? dst.ll : { ifindex: s.ifindex, proto: s.proto });
    if (!dst) {
      if (!s.connected) fail(E.EDESTADDRREQ);
      dst = { ip: s.raddr, port: s.rport };
    }
    const save = s.o.dontroute;
    if (flags & MSG.DONTROUTE) s.o.dontroute = true;
    try {
      if (s.kind === 'udp') return this.udpSend(s, data, dst.ip, dst.port);
      if (s.kind === 'ping') return this.pingSend(s, data, dst.ip);
      return this.rawSend(s, data, dst.ip);
    } finally { s.o.dontroute = save; }
  };
  P.pingSend = function (s, data, dst) {
    if (data.length < 8 || data[0] !== 8 || data[1] !== 0) fail(E.EINVAL);
    if (!s.lport) this.inetAutobind(s);
    const m = data.slice();
    wr16(m, 4, s.lport);
    m[2] = m[3] = 0;
    wr16(m, 2, csum(m, 0, m.length));
    const rt = this.routeOutput(dst, { bindDev: s.o.bindDev, dontroute: s.o.dontroute, src: s.laddr });
    if ((rt.bcast || dst === BCAST) && !s.o.broadcast) fail(E.EACCES);
    this.ipOutput(m, { src: s.laddr || rt.src, dst, proto: IPPROTO_ICMP, ttl: s.o.ttl, tos: s.o.tos, rt });
    this.snmp.Icmp.OutMsgs++; this.snmp.Icmp.OutEchos++;
    return data.length;
  };
  P.rawSend = function (s, data, dst) {
    const rt = this.routeOutput(dst, { bindDev: s.o.bindDev, dontroute: s.o.dontroute, src: s.laddr });
    if ((rt.bcast || dst === BCAST) && !s.o.broadcast) fail(E.EACCES);
    if (s.o.hdrincl) {
      if (data.length < 20) fail(E.EINVAL);
      if (data.length > rt.dev.mtu) fail(E.EMSGSIZE);
      const pkt = data.slice();
      const ihl = (pkt[0] & 15) * 4;
      if (ihl < 20 || ihl > pkt.length) fail(E.EINVAL);
      wr16(pkt, 2, pkt.length);
      if (!rd16(pkt, 4)) wr16(pkt, 4, this.nextIpId());
      if (!rd32(pkt, 12)) wr32(pkt, 12, rt.src);
      pkt[10] = pkt[11] = 0;
      wr16(pkt, 10, csum(pkt, 0, ihl));
      this.ipSendOnDev(rt, rd32(pkt, 16), pkt);
      return data.length;
    }
    if (s.proto === IPPROTO_ICMP && data.length >= 8) {
      this.snmp.Icmp.OutMsgs++;
      if (data[0] === 8) this.snmp.Icmp.OutEchos++;
    }
    this.ipOutput(data, { src: s.laddr || rt.src, dst, proto: s.proto, ttl: isMulticast(dst) ? s.o.mcastTtl : s.o.ttl, tos: s.o.tos, rt });
    return data.length;
  };

  P.sys_sendto = function (p, fd, buf, len, flags, addr, alen) {
    const f = this.sockOf(p, fd);
    if (f.unix) return this.unixSendto(p, f, buf, len, flags, addr, alen);
    const data = p.bytes(buf >>> 0, len >>> 0);
    return this.sockSend(p, f, data, flags, addr ? this.readDst(p, f.sk, addr >>> 0, alen) : null);
  };
  P.readDst = function (p, s, addr, alen) {
    if (s.domain === AF_PACKET) return { ll: this.readLl(p, s, addr, alen) };
    if (s.kind === 'tcp') return null;
    const a = readIn(p, addr, alen);
    if (a.fam !== AF_INET) fail(E.EAFNOSUPPORT);
    return { ip: a.ip, port: a.port };
  };
  P.sys_recvfrom = function (p, fd, buf, len, flags, addr, alenp) {
    const f = this.sockOf(p, fd);
    if (f.unix) return this.unixRecvfrom(p, f, buf, len, flags, addr, alenp);
    len >>>= 0;
    p.check(buf >>> 0, len);
    const r = this.sockRecv(p, f, len, flags);
    if (!(r && r.data)) return r;
    p.writeBytes(buf >>> 0, r.data);
    if (addr && f.sk.kind !== 'tcp') writeAddr(p, addr >>> 0, alenp >>> 0, this.srcAddrBytes(f.sk, r));
    else if (addr && alenp) p.w32(alenp >>> 0, 0);
    return (flags & MSG.TRUNC) && f.sk.kind !== 'tcp' ? r.full : r.data.length;
  };
  P.sys_sendmsg = function (p, fd, msg, flags) {
    const f = this.sockOf(p, fd);
    msg >>>= 0;
    const name = p.u32(msg), namelen = p.u32(msg + 4);
    const v = this.readIov(p, p.u32(msg + 8), p.u32(msg + 12));
    const total = v.reduce((s, x) => s + x[1], 0);
    const data = new Uint8Array(total); let o = 0;
    for (const [b, l] of v) { data.set(p.view(b, l), o); o += l; }
    if (f.unix) return this.unixSendBytes(p, f, data, name, namelen);
    return this.sockSend(p, f, data, flags, name ? this.readDst(p, f.sk, name, namelen) : null);
  };
  P.sys_recvmsg = function (p, fd, msg, flags) {
    const f = this.sockOf(p, fd);
    msg >>>= 0;
    if (f.unix) return this.unixRecvmsg(p, f, msg, flags);
    const s = f.sk;
    const v = this.readIov(p, p.u32(msg + 8), p.u32(msg + 12));
    const total = v.reduce((a, x) => a + x[1], 0);
    const r = this.sockRecv(p, f, total, flags);
    if (!(r && r.data)) return r;
    let off = 0;
    for (const [base, len] of v) {
      if (off >= r.data.length) break;
      const n = Math.min(len, r.data.length - off);
      p.writeBytes(base, r.data.subarray(off, off + n));
      off += n;
    }
    const name = p.u32(msg);
    if (name && s.kind !== 'tcp') writeAddr(p, name, msg + 4, this.srcAddrBytes(s, r));
    else p.w32(msg + 4, 0);
    let mflags = r.full > r.data.length ? MSG.TRUNC : 0;
    // ancillary data
    const ctl = p.u32(msg + 16), ctlCap = p.u32(msg + 20);
    const cms = [];
    if (r.m) {
      if (s.o.pktinfo && s.domain === AF_INET) {
        const d = new Uint8Array(12);
        new DataView(d.buffer).setInt32(0, r.m.ifindex || 0, true);
        const dev = this.devByIndex(r.m.ifindex);
        wr32(d, 4, (this.isLocalAddr(r.m.dst) ? r.m.dst : dev?.addr) || 0); wr32(d, 8, r.m.dst || 0);
        cms.push([SOL_IP, 8, d]);
      }
      if (s.o.recvttl && s.domain === AF_INET) { const d = new Uint8Array(4); d[0] = r.m.ttl; cms.push([SOL_IP, 2, d]); }
      if (s.o.recvtos && s.domain === AF_INET) cms.push([SOL_IP, 1, Uint8Array.of(r.m.tos)]);
      if (s.o.auxdata && s.domain === AF_PACKET) {
        const d = new Uint8Array(20), dv = new DataView(d.buffer);
        dv.setUint32(0, 1, true); dv.setUint32(4, r.full + (s.type === SOCK_DGRAM ? 0 : 0), true);
        dv.setUint32(8, r.data.length, true); dv.setUint16(12, 0, true); dv.setUint16(14, s.type === SOCK_DGRAM ? 0 : 14, true);
        cms.push([SOL_PACKET, 8, d]);
      }
    }
    let used = 0;
    for (const [lvl, type, d] of cms) {
      const clen = 12 + d.length, space = (clen + 3) & ~3;
      if (!ctl || used + clen > ctlCap) { mflags |= MSG.CTRUNC; break; }
      p.w32(ctl + used, clen); p.wi32(ctl + used + 4, lvl); p.wi32(ctl + used + 8, type);
      p.writeBytes(ctl + used + 12, d);
      used += Math.min(space, ctlCap - used);
    }
    p.w32(msg + 20, used);
    p.wi32(msg + 24, mflags);
    return (flags & MSG.TRUNC) && s.kind !== 'tcp' ? r.full : r.data.length;
  };
  P.sys_shutdown = function (p, fd, how) {
    const f = this.sockOf(p, fd);
    if (f.unix) return this.unixShutdown ? this.unixShutdown(p, f, how) : 0;
    if (how < 0 || how > 2) fail(E.EINVAL);
    const s = f.sk;
    if (s.kind === 'tcp') { this.tcpShutdown(s, how); return 0; }
    if (!s.connected && s.domain === AF_INET) fail(E.ENOTCONN);
    if (how !== 1) s.shutRd = true;
    if (how !== 0) s.shutWr = true;
    s.wake();
    return 0;
  };
  P.sockPoll = function (s) {
    if (!s) return POLL_NVAL;
    if (s.kind === 'tcp') return this.tcpPollMask(s);
    let m = 0x104;                                     // datagram sockets are always writable
    if (s.rxq.length || s.shutRd) m |= 0x41;
    if (s.err) m |= 8;
    if (s.shutRd && s.shutWr) m |= 0x10;
    return m;
  };

  // ---- socket options ---------------------------------------------------------------------------------
  P.sys_setsockopt = function (p, fd, level, opt, val, len) {
    const f = this.sockOf(p, fd);
    if (f.unix) return this.unixSetsockopt ? this.unixSetsockopt(p, f, level, opt, val, len) : 0;
    const s = f.sk, o = s.o;
    val >>>= 0; len >>>= 0;
    const int = () => { if (len < 4) { if (len >= 1 && level === SOL_IP) return p.u8[val]; fail(E.EINVAL); } return p.i32(val); };
    const bool = () => int() !== 0;
    if (level === SOL_SOCKET) {
      switch (opt) {
        case 1: return 0;                                         // SO_DEBUG
        case 2: o.reuseaddr = bool(); return 0;
        case 5: o.dontroute = bool(); return 0;
        case 6: o.broadcast = bool(); return 0;
        case 7: case 32: o.sndbuf = Math.max(4608, Math.min(int(), 4194304) * 2); if (s.kind === 'tcp') s.sndCap = Math.max(s.sndq.length, o.sndbuf); return 0;
        case 8: case 33: o.rcvbuf = Math.max(2304, Math.min(int(), 6291456) * 2); if (s.kind === 'tcp' && s.tcpState === 'CLOSED') s.rcvCap = o.rcvbuf; return 0;
        case 9: o.keepalive = bool(); return 0;
        case 10: o.oobinline = bool(); return 0;
        case 12: o.priority = int(); return 0;
        case 13: if (len < 8) fail(E.EINVAL); o.linger = { on: p.i32(val) !== 0, secs: p.i32(val + 4) }; return 0;
        case 15: o.reuseport = bool(); return 0;
        case 16: case 29: case 35: case 63: case 64: return 0;   // SO_PASSCRED, SO_TIMESTAMP(NS), SO_TIMESTAMPING
        case 18: o.rcvlowat = Math.max(1, int()); return 0;
        case 20: case 21: {                                         // SO_RCVTIMEO/SO_SNDTIMEO (32-bit timeval)
          if (len < 8) fail(E.EINVAL);
          const ms = p.i32(val) * 1000 + Math.floor(p.i32(val + 4) / 1000);
          if (opt === 20) o.rcvTimeo = ms; else o.sndTimeo = ms;
          return 0;
        }
        case 66: case 67: {                                         // SO_RCVTIMEO_NEW/SO_SNDTIMEO_NEW (64-bit)
          if (len < 16) fail(E.EINVAL);
          const ms = p.i64(val) * 1000 + Math.floor(p.i64(val + 8) / 1000);
          if (opt === 66) o.rcvTimeo = ms; else o.sndTimeo = ms;
          return 0;
        }
        case 25: {                                                  // SO_BINDTODEVICE
          const name = len ? new TextDecoder().decode(p.view(val, Math.min(len, 16))).replace(/\0.*/s, '') : '';
          if (!name) { o.bindDev = 0; return 0; }
          if (p.euid !== 0) fail(E.EPERM);
          const dev = this.devByName(name);
          if (!dev) fail(E.ENODEV);
          o.bindDev = dev.index;
          return 0;
        }
        case 26: case 27: case 50: return 0;                        // SO_ATTACH_FILTER/DETACH/LOCK_FILTER
        case 36: if (p.euid !== 0) fail(E.EPERM); o.mark = int(); return 0;
      }
      fail(E.ENOPROTOOPT);
    }
    if (level === SOL_IP && s.domain === AF_INET) {
      switch (opt) {
        case 1: o.tos = int() & 0xff; return 0;
        case 2: { const v = int(); if (v !== -1 && (v < 1 || v > 255)) fail(E.EINVAL); o.ttl = v; return 0; }
        case 3: if (s.kind !== 'raw') fail(E.ENOPROTOOPT); o.hdrincl = bool(); return 0;
        case 4: return 0;                                           // IP_OPTIONS
        case 8: o.pktinfo = bool(); return 0;
        case 10: o.mtuDisc = int(); return 0;
        case 11: o.recverr = bool(); return 0;
        case 12: o.recvttl = bool(); return 0;
        case 13: o.recvtos = bool(); return 0;
        case 32: {                                                  // IP_MULTICAST_IF
          if (len >= 12) { o.mcastIf = p.i32(val + 8); return 0; }
          const a = len >= 4 ? rd32(p.view(val, 4), 0) : 0;
          o.mcastIf = a ? (this.ifaces.find(d => d.addr === a)?.index ?? fail(E.EADDRNOTAVAIL)) : 0;
          return 0;
        }
        case 33: { const v = int(); o.mcastTtl = v === -1 ? 1 : v; return 0; }
        case 34: o.mcastLoop = bool(); return 0;
        case 35: case 36: {                                         // IP_ADD/DROP_MEMBERSHIP
          if (len < 8) fail(E.EINVAL);
          const b = p.view(val, Math.min(len, 12));
          const g = rd32(b, 0), ifa = rd32(b, 4);
          if (!isMulticast(g)) fail(E.EINVAL);
          let dev = len >= 12 && new DataView(b.buffer, b.byteOffset).getInt32(8, true) ? this.devByIndex(new DataView(b.buffer, b.byteOffset).getInt32(8, true)) : null;
          if (!dev && ifa) dev = this.ifaces.find(d => d.addr === ifa);
          if (!dev) { try { dev = this.routeOutput(g).dev; } catch { fail(E.ENODEV); } }
          s.mcastJoined ||= [];
          if (opt === 35) { dev.mcast.add(g); s.mcastJoined.push([dev, g]); }
          else {
            const i = s.mcastJoined.findIndex(([d, x]) => d === dev && x === g);
            if (i < 0) fail(E.EADDRNOTAVAIL);
            s.mcastJoined.splice(i, 1); dev.mcast.delete(g);
          }
          return 0;
        }
        case 15: case 19: case 49: return 0;                        // IP_RECVRETOPTS, IP_FREEBIND, IP_BIND_ADDRESS_NO_PORT
      }
      fail(E.ENOPROTOOPT);
    }
    if (level === SOL_TCP && s.kind === 'tcp') {
      switch (opt) {
        case 1: o.nodelay = bool(); if (o.nodelay) this.tcpOutput(s); return 0;
        case 2: { const v = int(); if (v && (v < 88 || v > 32767)) fail(E.EINVAL); o.maxseg = v; return 0; }
        case 3: o.cork = bool(); if (!o.cork) this.tcpOutput(s); return 0;
        case 4: { const v = int(); if (v < 1) fail(E.EINVAL); o.keepIdle = v; return 0; }
        case 5: { const v = int(); if (v < 1) fail(E.EINVAL); o.keepIntvl = v; return 0; }
        case 6: { const v = int(); if (v < 1) fail(E.EINVAL); o.keepCnt = v; return 0; }
        case 7: case 8: case 9: case 10: case 12: case 18: case 13: case 23: return 0;
      }
      fail(E.ENOPROTOOPT);
    }
    if (level === SOL_RAW && s.kind === 'raw') {
      if (opt === 1 && s.proto === IPPROTO_ICMP) { if (len < 4) fail(E.EINVAL); o.icmpFilter = p.u32(val); return 0; }
      fail(E.ENOPROTOOPT);
    }
    if (level === SOL_PACKET && s.domain === AF_PACKET) {
      switch (opt) {
        case 1: case 2: {                                           // PACKET_ADD/DROP_MEMBERSHIP
          if (len < 8) fail(E.EINVAL);
          const dev = this.devByIndex(p.i32(val));
          if (!dev) fail(E.ENODEV);
          const type = p.u16(val + 4);
          if (type === 1) {                                         // PACKET_MR_PROMISC
            if (opt === 1 && !s.promiscDev) { s.promiscDev = dev; this.devPromisc(dev, 1); }
            if (opt === 2 && s.promiscDev) { this.devPromisc(s.promiscDev, -1); s.promiscDev = null; }
          }
          return 0;
        }
        case 8: o.auxdata = bool(); return 0;
        case 3: case 6: case 10: case 20: return 0;
      }
      fail(E.ENOPROTOOPT);
    }
    fail(E.ENOPROTOOPT);
  };
  P.devPromisc = function (dev, d) {
    dev.promisc = Math.max(0, (dev.promisc || 0) + d);
    const was = dev.flags & IFF.PROMISC;
    if (dev.promisc || dev.userPromisc) dev.flags |= IFF.PROMISC; else dev.flags &= ~IFF.PROMISC;
    if (was !== (dev.flags & IFF.PROMISC)) this.log(6, `device ${dev.name} ${was ? 'left' : 'entered'} promiscuous mode`);
  };
  P.sys_getsockopt = function (p, fd, level, opt, val, lenp) {
    const f = this.sockOf(p, fd);
    if (f.unix) return this.unixGetsockopt ? this.unixGetsockopt(p, f, level, opt, val, lenp) : 0;
    const s = f.sk, o = s.o;
    val >>>= 0; lenp >>>= 0;
    const cap = p.i32(lenp);
    if (cap < 0) fail(E.EINVAL);
    const out = (bytes) => { const n = Math.min(cap, bytes.length); p.writeBytes(val, bytes.subarray(0, n)); p.wi32(lenp, n); return 0; };
    const int = (v) => { const b = new Uint8Array(4); new DataView(b.buffer).setInt32(0, v | 0, true); return out(b); };
    const tv = (ms, wide) => {
      const b = new Uint8Array(wide ? 16 : 8), dv = new DataView(b.buffer);
      if (wide) { dv.setBigInt64(0, BigInt(Math.floor(ms / 1000)), true); dv.setBigInt64(8, BigInt((ms % 1000) * 1000), true); }
      else { dv.setInt32(0, Math.floor(ms / 1000), true); dv.setInt32(4, (ms % 1000) * 1000, true); }
      return out(b);
    };
    if (level === SOL_SOCKET) {
      switch (opt) {
        case 1: return int(0);
        case 2: return int(o.reuseaddr);
        case 3: return int(s.type);
        case 4: { const e = s.err; s.err = 0; return int(e); }
        case 5: return int(o.dontroute);
        case 6: return int(o.broadcast);
        case 7: return int(o.sndbuf);
        case 8: return int(o.rcvbuf);
        case 9: return int(o.keepalive);
        case 10: return int(o.oobinline);
        case 12: return int(o.priority);
        case 13: { const b = new Uint8Array(8), dv = new DataView(b.buffer); dv.setInt32(0, o.linger?.on ? 1 : 0, true); dv.setInt32(4, o.linger?.secs || 0, true); return out(b); }
        case 15: return int(o.reuseport);
        case 17: { const b = new Uint8Array(12), dv = new DataView(b.buffer); dv.setInt32(4, -1, true); dv.setInt32(8, -1, true); return out(b); }
        case 18: return int(o.rcvlowat);
        case 19: return int(1);
        case 20: return tv(o.rcvTimeo, false);
        case 21: return tv(o.sndTimeo, false);
        case 66: return tv(o.rcvTimeo, true);
        case 67: return tv(o.sndTimeo, true);
        case 25: { const n = o.bindDev ? this.devByIndex(o.bindDev)?.name || '' : ''; return out(new TextEncoder().encode(n + '\0')); }
        case 30: return int(s.kind === 'tcp' && s.tcpState === 'LISTEN');
        case 36: return int(o.mark);
        case 38: return int(s.proto);
        case 39: return int(s.domain);
      }
      fail(E.ENOPROTOOPT);
    }
    if (level === SOL_IP && s.domain === AF_INET) {
      switch (opt) {
        case 1: return int(o.tos);
        case 2: return int(o.ttl < 0 ? this.netSysctl.ip_default_ttl : o.ttl);
        case 3: return int(o.hdrincl);
        case 8: return int(o.pktinfo);
        case 10: return int(o.mtuDisc);
        case 11: return int(o.recverr);
        case 12: return int(o.recvttl);
        case 13: return int(o.recvtos);
        case 14: {                                                  // IP_MTU
          if (!s.connected) fail(E.ENOTCONN);
          return int(this.routeOutput(s.raddr).dev.mtu);
        }
        case 33: return int(o.mcastTtl);
        case 34: return int(o.mcastLoop);
      }
      fail(E.ENOPROTOOPT);
    }
    if (level === SOL_TCP && s.kind === 'tcp') {
      switch (opt) {
        case 1: return int(o.nodelay);
        case 2: return int(s.mss || o.maxseg || 536);
        case 3: return int(o.cork);
        case 4: return int(o.keepIdle);
        case 5: return int(o.keepIntvl);
        case 6: return int(o.keepCnt);
        case 7: return int(this.netSysctl.tcp_syn_retries);
        case 11: {                                                  // TCP_INFO (the leading fields)
          const st = { ESTABLISHED: 1, SYN_SENT: 2, SYN_RECV: 3, FIN_WAIT1: 4, FIN_WAIT2: 5, TIME_WAIT: 6, CLOSED: 7, CLOSE_WAIT: 8, LAST_ACK: 9, LISTEN: 10, CLOSING: 11 };
          const b = new Uint8Array(104), dv = new DataView(b.buffer);
          b[0] = st[s.tcpState] || 7; b[1] = 0; b[2] = s.retries || 0;
          b[6] = ((s.sndWscale || 0) << 4) | (s.rcvWscale || 0);
          dv.setUint32(8, (s.rto || 1000) * 1000, true);
          dv.setUint32(16, s.mss || 0, true); dv.setUint32(20, s.mss || 0, true);
          dv.setUint32(68, Math.round((s.srtt || 0) * 1000), true); dv.setUint32(72, Math.round((s.rttvar || 0) * 1000), true);
          dv.setUint32(76, s.ssthresh > 1e9 ? 0x7fffffff : Math.floor(s.ssthresh / (s.mss || 1)), true);
          dv.setUint32(80, Math.floor((s.cwnd || 0) / (s.mss || 1)), true);
          return out(b);
        }
        case 13: return out(new TextEncoder().encode('reno\0'));
        case 12: return int(1);
      }
      fail(E.ENOPROTOOPT);
    }
    if (level === SOL_RAW && s.kind === 'raw' && opt === 1) return int(o.icmpFilter);
    if (level === SOL_PACKET && s.domain === AF_PACKET && opt === 8) return int(o.auxdata);
    fail(E.ENOPROTOOPT);
  };

  // ---- ioctls ------------------------------------------------------------------------------------------
  P.sockIoctl = function (p, f, req, arg) {
    const s = f.sk;
    switch (req) {
      case 0x541B: {                                               // FIONREAD / SIOCINQ
        let n = 0;
        if (s.kind === 'tcp') { if (s.tcpState === 'LISTEN') fail(E.EINVAL); n = s.rcvq.length; }
        else n = s.rxq.length ? s.rxq[0].data.length : 0;
        p.wi32(arg, n); return 0;
      }
      case 0x5411: p.wi32(arg, s.kind === 'tcp' ? (s.tcpState === 'LISTEN' ? fail(E.EINVAL) : s.sndq.length) : 0); return 0;   // SIOCOUTQ
      case 0x5421: if (p.u32(arg)) f.flags |= O.NONBLOCK; else f.flags &= ~O.NONBLOCK; return 0;          // FIONBIO
      case 0x8906: case 0x8907: fail(E.ENOENT);                    // SIOCGSTAMP(NS)
      case 0x8904: case 0x8902: case 0x8903: case 0x8901: p.wi32(arg, 0); return 0;   // SIOCGPGRP etc
    }
    return this.devIoctl(p, req, arg);
  };

  P.devIoctl = function (p, req, arg) {
    const root = () => { if (p.euid !== 0) fail(E.EPERM); };
    const ifr = () => {
      const name = p.str(arg, 16).replace(/\0.*/s, '');
      const d = this.devByName(name.split(':')[0]);
      if (!d) fail(E.ENODEV);
      return d;
    };
    const sin = (a, ip) => { p.zero(a, 16); p.w16(a, AF_INET); p.writeBytes(a + 4, Uint8Array.of(ip >>> 24, (ip >>> 16) & 255, (ip >>> 8) & 255, ip & 255)); };
    const rdIp = (a) => rd32(p.view(a + 4, 4), 0);
    const rdFam = (a) => p.u16(a);
    switch (req) {
      case 0x8912: {   // SIOCGIFCONF
        const len = p.i32(arg), buf = p.u32(arg + 4);
        const list = this.ifaces.filter(i => i.addr);
        if (!buf) { p.wi32(arg, list.length * 32); return 0; }
        let o = 0;
        for (const i of list) {
          if (o + 32 > len) break;
          p.zero(buf + o, 32); p.writeStr(buf + o, i.name, 16); sin(buf + o + 16, i.addr);
          o += 32;
        }
        p.wi32(arg, o);
        return 0;
      }
      case 0x8913: p.w16(arg + 16, ifr().flags); return 0;                   // SIOCGIFFLAGS
      case 0x8914: {                                                         // SIOCSIFFLAGS
        root();
        const d = ifr();
        const want = p.u16(arg + 16);
        const keep = IFF.LOOPBACK | IFF.BROADCAST | IFF.POINTOPOINT | IFF.RUNNING;
        const wasUp = d.up;
        d.userPromisc = (want & IFF.PROMISC) !== 0;
        d.flags = (d.flags & keep) | (want & ~keep & ~IFF.PROMISC) | (d.flags & IFF.PROMISC);
        this.devPromisc(d, 0);
        d.updateRunning();
        if (wasUp !== d.up) {
          if (d.up && !d.loopback) this.log(6, `${d.name}: link ${d.carrier ? 'becomes ready' : 'is not ready'}`);
          this.syncRoutes(d);
          if (!d.up) for (const sk of this.tcpSocks) if (sk.tcpState === 'SYN_SENT') sk.wake();
        }
        return 0;
      }
      case 0x8915: { const d = ifr(); if (!d.addr) fail(E.EADDRNOTAVAIL); sin(arg + 16, d.addr); return 0; }
      case 0x8916: {                                                         // SIOCSIFADDR
        root();
        const d = ifr();
        if (rdFam(arg + 16) !== AF_INET) fail(E.EINVAL);
        const ip = rdIp(arg + 16);
        if (!ip) { d.addr = d.mask = d.bcast = 0; this.syncRoutes(d); return 0; }
        const a = ip >>> 24;
        d.addr = ip;
        d.mask = (a < 128 ? 0xff000000 : a < 192 ? 0xffff0000 : 0xffffff00) >>> 0;
        d.bcast = (d.flags & IFF.BROADCAST) ? (d.addr | ~d.mask) >>> 0 : 0;
        this.syncRoutes(d);
        return 0;
      }
      case 0x8917: { const d = ifr(); if (!d.addr) fail(E.EADDRNOTAVAIL); sin(arg + 16, 0); return 0; }      // SIOCGIFDSTADDR
      case 0x8918: root(); ifr(); return 0;                                  // SIOCSIFDSTADDR
      case 0x8919: { const d = ifr(); if (!d.addr) fail(E.EADDRNOTAVAIL); sin(arg + 16, d.bcast); return 0; }
      case 0x891a: { root(); const d = ifr(); if (!d.addr) fail(E.EADDRNOTAVAIL); d.bcast = rdIp(arg + 16); return 0; }
      case 0x891b: { const d = ifr(); if (!d.addr) fail(E.EADDRNOTAVAIL); sin(arg + 16, d.mask); return 0; }
      case 0x891c: {                                                         // SIOCSIFNETMASK
        root();
        const d = ifr();
        if (!d.addr) fail(E.EADDRNOTAVAIL);
        const m = rdIp(arg + 16);
        const inv = (~m) >>> 0;
        if ((inv & (inv + 1)) !== 0) fail(E.EINVAL);              // not contiguous
        const oldDefault = (d.addr | ~d.mask) >>> 0;
        d.mask = m >>> 0;
        if ((d.flags & IFF.BROADCAST) && (d.bcast === oldDefault || !d.bcast)) d.bcast = (d.addr | ~d.mask) >>> 0;
        this.syncRoutes(d);
        return 0;
      }
      case 0x891d: ifr(); p.wi32(arg + 16, 0); return 0;                     // SIOCGIFMETRIC
      case 0x891e: root(); ifr(); fail(E.EOPNOTSUPP);                         // SIOCSIFMETRIC
      case 0x8921: p.wi32(arg + 16, ifr().mtu); return 0;                    // SIOCGIFMTU
      case 0x8922: {                                                         // SIOCSIFMTU
        root();
        const d = ifr(), v = p.i32(arg + 16);
        if (v < 68 || v > (d.loopback ? 65536 : 9000)) fail(E.EINVAL);
        d.mtu = v;
        return 0;
      }
      case 0x8923: {                                                         // SIOCSIFNAME
        root();
        const d = ifr();
        const nn = p.str(arg + 16, 16).replace(/\0.*/s, '');
        if (d.up) fail(E.EBUSY);
        if (!nn || nn.includes('/') || nn.includes(':')) fail(E.EINVAL);
        if (this.devByName(nn)) fail(E.EEXIST);
        this.log(6, `${nn}: renamed from ${d.name}`);
        d.name = nn;
        return 0;
      }
      case 0x8924: {                                                         // SIOCSIFHWADDR
        root();
        const d = ifr();
        if (d.loopback) fail(E.EOPNOTSUPP);
        if (p.u16(arg + 16) !== 1) fail(E.EINVAL);
        const mac = p.bytes(arg + 18, 6);
        if (mac[0] & 1 || mac.every(x => x === 0)) fail(E.EADDRNOTAVAIL);
        if (d.up) fail(E.EBUSY);
        d.mac = mac;
        return 0;
      }
      case 0x8927: { const d = ifr(); p.zero(arg + 16, 16); p.w16(arg + 16, d.type); p.writeBytes(arg + 18, d.mac); return 0; }   // SIOCGIFHWADDR
      case 0x8931: case 0x8932: root(); ifr(); return 0;                      // SIOCADD/DELMULTI
      case 0x8933: p.wi32(arg + 16, ifr().index); return 0;                  // SIOCGIFINDEX
      case 0x8942: p.wi32(arg + 16, ifr().txq); return 0;                    // SIOCGIFTXQLEN
      case 0x8943: { root(); const d = ifr(); const v = p.i32(arg + 16); if (v < 0) fail(E.EINVAL); d.txq = v; return 0; }
      case 0x8946: case 0x8947: case 0x8948: case 0x8949: ifr(); fail(E.EOPNOTSUPP);   // ethtool, MII
      case 0x8970: ifr(); p.zero(arg + 16, 16); return 0;                    // SIOCGIFMAP
      case 0x8971: root(); ifr(); fail(E.EOPNOTSUPP);
      case 0x8910: {                                                         // SIOCGIFNAME
        const d = this.devByIndex(p.i32(arg + 16));
        if (!d) fail(E.ENODEV);
        p.writeStr(arg, d.name, 16); return 0;
      }
      case 0x890b: case 0x890c: return this.routeIoctl(p, req, arg);
      case 0x8953: case 0x8954: case 0x8955: return this.arpIoctl(p, req, arg);
      case 0x8982: case 0x8983: fail(E.EOPNOTSUPP);                           // SIOCGIFVLAN/SIOCSIFVLAN: no 8021q module
    }
    fail(E.ENOTTY);
  };

  // struct rtentry (wasm32): pad1@0 dst@4 gateway@20 genmask@36 flags@52 metric@64 dev@68
  P.routeIoctl = function (p, req, arg) {
    if (p.euid !== 0) fail(E.EPERM);
    const v = p.view(arg, 72);
    const dst = rd32(v, 8), gw = rd32(v, 24), mask = rd32(v, 40);
    const flags = v[52] | (v[53] << 8);
    const metric = (v[64] | (v[65] << 8)) << 16 >> 16;
    const devp = p.u32(arg + 68);
    let dev = null;
    if (devp) { dev = this.devByName(p.str(devp, 16)); if (!dev) fail(E.ENODEV); }
    if ((dst & ~mask) >>> 0) fail(E.EINVAL);
    if (req === 0x890b) {
      if (flags & RTF.GATEWAY) {
        const via = this.routes.find(r => !(r.flags & RTF.GATEWAY) && r.dev.up && ((gw ^ r.dst) & r.mask) === 0 && (!dev || r.dev === dev));
        if (!via) fail(E.ENETUNREACH);
        dev ||= via.dev;
      }
      if (!dev) {
        const via = this.ifaces.find(d => d.up && d.addr && !d.loopback && ((dst ^ d.addr) & d.mask) === 0);
        if (!via) fail(E.ENODEV);
        dev = via;
      }
      if (!dev.up) fail(E.ENETDOWN);
      const m = metric > 0 ? metric - 1 : 0;
      if (this.routes.some(r => r.dst === dst && r.mask === mask && r.metric === m && (r.dev === dev || !(flags & RTF.GATEWAY)))) fail(E.EEXIST);
      this.routes.push({ dev, dst, gw: (flags & RTF.GATEWAY) ? gw : 0, mask, flags: (flags | RTF.UP) & 0xffff, metric: m, kernel: false });
      return 0;
    }
    const i = this.routes.findIndex(r => r.dst === dst && r.mask === mask &&
      (!(flags & RTF.GATEWAY) || !gw || r.gw === gw) && (!dev || r.dev === dev) && (metric <= 0 || r.metric === metric - 1));
    if (i < 0) fail(E.ESRCH);
    this.routes.splice(i, 1);
    return 0;
  };
  // struct arpreq: arp_pa@0 arp_ha@16 arp_flags@32 arp_netmask@36 arp_dev@52
  P.arpIoctl = function (p, req, arg) {
    if (req !== 0x8954 && p.euid !== 0) fail(E.EPERM);
    if (p.u16(arg) !== AF_INET) fail(E.EAFNOSUPPORT);
    const ip = rd32(p.view(arg + 4, 4), 0);
    const flags = p.i32(arg + 32);
    const name = p.str(arg + 52, 16).replace(/\0.*/s, '');
    let dev = name ? this.devByName(name) : null;
    if (name && !dev) fail(E.ENODEV);
    if (!dev) {
      try { dev = this.routeOutput(ip).dev; } catch { fail(E.ENETUNREACH); }
    }
    if (dev.loopback) fail(E.EINVAL);
    const n = this.neighFind(dev, ip);
    if (req === 0x8954) {                     // SIOCGARP
      if (!n || n.state === 'INCOMPLETE' || n.state === 'FAILED') fail(E.ENXIO);
      p.w16(arg + 16, 1); p.writeBytes(arg + 18, n.mac);
      p.wi32(arg + 32, n.state === 'PERM' ? 0x6 : 0x2);
      return 0;
    }
    if (req === 0x8953) {                     // SIOCDARP
      if (!n) fail(E.ENXIO);
      if (n.timer) clearTimeout(n.timer);
      this.neigh.splice(this.neigh.indexOf(n), 1);
      return 0;
    }
    // SIOCSARP
    if (p.u16(arg + 16) !== 1) fail(E.EINVAL);
    const mac = p.bytes(arg + 18, 6);
    if (n) { this.neighUpdate(n, mac); if (flags & 0x4) n.state = 'PERM'; }
    else this.neigh.push({ dev, ip, mac, state: (flags & 0x4) ? 'PERM' : 'REACHABLE', queue: [], tries: 0, timer: null, updated: this.uptimeMs() });
    return 0;
  };
}
