// Sockets. There is no network hardware: AF_INET sockets exist so that
// interface configuration (ifconfig/route on "lo") behaves like a machine
// without a network card, and connections fail the way they would there.
import { E, O, POLL, S } from './constants.js';
import { fail, Inode } from './vfs.js';
import { OpenFile } from './files.js';
import { enc, WaitQueue } from './sched.js';

const AF_UNIX = 1, AF_INET = 2, AF_INET6 = 10, AF_NETLINK = 16, AF_PACKET = 17;
const IFF_UP = 1, IFF_LOOPBACK = 8, IFF_RUNNING = 0x40;

const ipStr = (n) => [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join('.');
// /proc/net/route prints the in-memory (network order) address as a
// little-endian hex word: 127.0.0.1 -> "0100007F"
const hexLE = (n) => [n & 255, (n >>> 8) & 255, (n >>> 16) & 255, n >>> 24].map(b => b.toString(16).toUpperCase().padStart(2, '0')).join('');

export function installNet(K) {
  const P = K.prototype;

  P.initNet = function () {
    this.ifaces = [{ name: 'lo', index: 1, flags: IFF_LOOPBACK, addr: 0, mask: 0, bcast: 0, mtu: 65536, txq: 1000 }];
    this.routes = [];
  };
  P.iface = function (p, ifr) {
    const name = p.str(ifr, 16).replace(/\0.*/, '');
    const i = this.ifaces.find(x => x.name === name);
    if (!i) fail(E.ENODEV);
    return i;
  };
  P.netDevText = function () {
    let s = 'Inter-|   Receive                                                |  Transmit\n' +
      ' face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed\n';
    for (const i of this.ifaces) s += `${i.name.padStart(6)}:       0       0    0    0    0     0          0         0        0       0    0    0    0     0       0          0\n`;
    return s;
  };
  P.netRouteText = function () {
    let s = 'Iface\tDestination\tGateway \tFlags\tRefCnt\tUse\tMetric\tMask\t\tMTU\tWindow\tIRTT                                                       \n';
    for (const r of this.routes) {
      s += `${r.dev}\t${hexLE(r.dst)}\t${hexLE(r.gw)}\t${r.flags.toString(16).toUpperCase().padStart(4, '0')}\t0\t0\t${r.metric}\t${hexLE(r.mask)}\t0\t0\t0                                                                            \n`;
    }
    return s;
  };

  const sockOps = {
    read(k, p, f, len) {
      const r = k.inetRecv(p, f, len, 0);
      return r instanceof Uint8Array || !r.data ? r : r.data;
    },
    write(k, p, f, b) {
      if (f.sock.type === 1) fail(E.ENOTCONN);
      if (!f.peer) fail(E.EDESTADDRREQ);
      return k.inetSend(p, f, b, f.peer);
    },
    poll(k, p, f) {
      let mask = f.sock.type === 1 && !f.connected ? 0 : POLL.OUT | POLL.WRNORM;
      if (f.rxq.length) mask |= POLL.IN | POLL.RDNORM;
      if (f.sockErr) mask |= POLL.ERR;
      return { mask, queues: [f.rxWait] };
    },
    ioctl(k, p, f, req, arg) { return k.sockIoctl(p, f, req >>> 0, arg >>> 0); },
    close() {},
  };

  const csum = (b, off, len) => {
    let s = 0;
    for (let i = 0; i + 1 < len; i += 2) s += (b[off + i] << 8) | b[off + i + 1];
    if (len & 1) s += b[off + len - 1] << 8;
    while (s >> 16) s = (s & 0xffff) + (s >>> 16);
    return ~s & 0xffff;
  };
  const loopUp = (k) => (k.ifaces[0].flags & IFF_UP) !== 0;
  P.readSockaddrIp = function (p, addr) {
    if (p.u16(addr) !== AF_INET) fail(E.EAFNOSUPPORT);
    return { ip: (p.u8[addr + 4] << 24 | p.u8[addr + 5] << 16 | p.u8[addr + 6] << 8 | p.u8[addr + 7]) >>> 0, port: p.u8[addr + 2] << 8 | p.u8[addr + 3] };
  };
  // Send a datagram from an AF_INET socket. Only loopback exists.
  P.inetSend = function (p, f, data, dst) {
    if (dst.ip >>> 24 !== 127 || !loopUp(this)) fail(E.ENETUNREACH);
    const { type, proto } = f.sock;
    const icmp = proto === 1 && (type === 3 || type === 2);
    if (icmp && data.length >= 8 && data[0] === 8) {
      // ICMP echo request -> echo reply from the loopback address
      const reply = new Uint8Array(data);
      reply[0] = 0; reply[2] = reply[3] = 0;
      const c = csum(reply, 0, reply.length);
      reply[2] = c >> 8; reply[3] = c & 255;
      let pkt = reply;
      if (type === 3) {     // raw sockets also receive the IP header
        pkt = new Uint8Array(20 + reply.length);
        pkt.set([0x45, 0, (pkt.length >> 8) & 255, pkt.length & 255, (this.ipId >> 8) & 255, this.ipId & 255, 0x40, 0, 64, 1, 0, 0]);
        this.ipId = ((this.ipId || 0) + 1) & 0xffff;
        pkt.set([dst.ip >>> 24, (dst.ip >>> 16) & 255, (dst.ip >>> 8) & 255, dst.ip & 255], 12);
        pkt.set([127, 0, 0, 1], 16);
        const hc = csum(pkt, 0, 20);
        pkt[10] = hc >> 8; pkt[11] = hc & 255;
        pkt.set(reply, 20);
      }
      f.rxq.push({ data: pkt, src: dst.ip, port: 0 });
      f.rxWait.wakeAll(this);
    } else if (type === 2 && !icmp) {
      // UDP to a loopback port nobody listens on: ICMP port unreachable
      f.sockErr = E.ECONNREFUSED;
      f.rxWait.wakeAll(this);
    }
    return data.length;
  };
  // Receive: returns {data, src, port} | Block; throws errors.
  P.inetRecv = function (p, f, len, flags) {
    if (f.rxq.length) {
      const m = (flags & 2) ? f.rxq[0] : f.rxq.shift();    // MSG_PEEK
      return { data: m.data.subarray(0, len), full: m.data.length, src: m.src, port: m.port };
    }
    if (f.sockErr) { const e = f.sockErr; f.sockErr = 0; fail(e); }
    if (f.sock.type === 1 && !f.connected) fail(E.ENOTCONN);
    if ((flags & 0x40) || (f.flags & O.NONBLOCK)) fail(E.EAGAIN);
    if (f.rcvTimeoutMs) {
      if (!p.sysState) p.sysState = { deadline: this.uptimeMs() + f.rcvTimeoutMs };
      const left = p.sysState.deadline - this.uptimeMs();
      if (left <= 0) fail(E.EAGAIN);
      return this.block([f.rxWait], left);
    }
    return this.block([f.rxWait]);
  };
  P.writeSockaddrIn = function (p, addr, alenp, ip, port) {
    if (!addr || !alenp) return;
    const cap = p.u32(alenp);
    const b = new Uint8Array(16);
    b[0] = AF_INET; b[2] = port >> 8; b[3] = port & 255;
    b[4] = ip >>> 24; b[5] = (ip >>> 16) & 255; b[6] = (ip >>> 8) & 255; b[7] = ip & 255;
    p.writeBytes(addr, b.subarray(0, Math.min(cap, 16)));
    p.w32(alenp, 16);
  };

  P.sys_socket = function (p, domain, type, proto) {
    const t = type & 0xf;
    if (domain === AF_INET || domain === AF_INET6) {
      if (t === 3 && p.euid !== 0) fail(E.EPERM);          // SOCK_RAW
      if (![1, 2, 3].includes(t)) fail(E.EINVAL);
    } else if (domain === AF_PACKET) {
      if (p.euid !== 0) fail(E.EPERM);
    } else if (domain === AF_UNIX) {
      if (this.unixSocket) return this.unixSocket(p, type, proto);
      fail(E.EAFNOSUPPORT);
    } else fail(E.EAFNOSUPPORT);
    const ino = new Inode(this.sockfs, S.IFSOCK | 0o777, p.fsuid, p.fsgid);
    const f = new OpenFile(ino, O.RDWR | (type & O.NONBLOCK), `socket:[${ino.ino}]`, sockOps);
    f.sock = { domain, type: t, proto };
    f.rxq = [];
    f.rxWait = new WaitQueue();
    f.sockErr = 0;
    return this.newFd(p, f, type & O.CLOEXEC);
  };
  P.sockOf = function (p, fd) {
    const f = p.getFile(fd);
    if (!f.sock) fail(E.ENOTSOCK);
    return f;
  };
  P.sys_socketpair = function () { return -E.EOPNOTSUPP; };
  P.sys_bind = function (p, fd, addr, len) {
    const f = this.sockOf(p, fd);
    if (f.unix) return this.unixBind(p, f, addr, len);
    if (f.sock.domain === AF_PACKET) fail(E.ENODEV);
    if (f.sock.domain === AF_INET) {
      const ip = (p.u8[addr + 4] << 24 | p.u8[addr + 5] << 16 | p.u8[addr + 6] << 8 | p.u8[addr + 7]) >>> 0;
      if (ip !== 0 && !(ip >>> 24 === 127 && this.ifaces[0].flags & IFF_UP)) fail(E.EADDRNOTAVAIL);
      const port = p.u8[addr + 2] << 8 | p.u8[addr + 3];
      if (port && port < 1024 && p.euid !== 0) fail(E.EACCES);
    }
    return 0;
  };
  P.sys_listen = function (p, fd) {
    const f = this.sockOf(p, fd);
    if (f.unix) return this.unixListen(p, f);
    if (f.sock.type !== 1) fail(E.EOPNOTSUPP);
    return 0;
  };
  P.sys_accept4 = function (p, fd, addr, lenp, flags) {
    const f = this.sockOf(p, fd);
    if (f.unix) return this.unixAccept(p, f, addr, lenp, flags);
    if (f.flags & O.NONBLOCK) fail(E.EAGAIN);
    return this.block([]);
  };
  P.sys_accept = function (p, fd, addr, lenp) { return this.sys_accept4(p, fd, addr, lenp, 0); };
  P.inetUnreachable = function (p, addr) {
    const fam = p.u16(addr);
    if (fam === AF_INET) {
      const a = p.u8[addr + 4];
      if (a === 127 && (this.ifaces[0].flags & IFF_UP)) return E.ECONNREFUSED;
    }
    return E.ENETUNREACH;
  };
  P.sys_connect = function (p, fd, addr, len) {
    const f = this.sockOf(p, fd);
    if (f.unix) return this.unixConnect(p, f, addr >>> 0, len);
    const e = this.inetUnreachable(p, addr >>> 0);
    if (f.sock.type !== 1) {
      // datagram "connect" just records the peer
      if (e === E.ENETUNREACH) fail(e);
      f.peer = this.readSockaddrIp(p, addr >>> 0);
      f.connected = true;
      return 0;
    }
    fail(e);   // TCP: nothing listens on loopback; no route elsewhere
  };
  P.sys_sendto = function (p, fd, buf, len, flags, addr, alen) {
    const f = this.sockOf(p, fd);
    if (f.unix) return this.unixSendto(p, f, buf, len, flags, addr, alen);
    let dst = f.peer;
    if (addr) dst = this.readSockaddrIp(p, addr >>> 0);
    if (!dst) fail(f.sock.type === 1 ? E.ENOTCONN : E.EDESTADDRREQ);
    if (f.sock.type === 1) fail(E.ENOTCONN);
    return this.inetSend(p, f, p.bytes(buf >>> 0, len >>> 0), dst);
  };
  P.sys_recvfrom = function (p, fd, buf, len, flags, addr, alenp) {
    const f = this.sockOf(p, fd);
    if (f.unix) return this.unixRecvfrom(p, f, buf, len, flags, addr, alenp);
    const r = this.inetRecv(p, f, len >>> 0, flags);
    if (!(r && r.data)) return r;
    p.writeBytes(buf >>> 0, r.data);
    this.writeSockaddrIn(p, addr >>> 0, alenp >>> 0, r.src, r.port);
    return (flags & 0x20) ? r.full : r.data.length;    // MSG_TRUNC
  };
  P.sys_sendmsg = function (p, fd, msg, flags) {
    const f = this.sockOf(p, fd);
    const name = p.u32(msg >>> 0), namelen = p.u32((msg >>> 0) + 4);
    const iov = p.u32((msg >>> 0) + 8), iovlen = p.u32((msg >>> 0) + 12);
    const v = this.readIov(p, iov, iovlen);
    const total = v.reduce((s, x) => s + x[1], 0);
    const data = new Uint8Array(total); let o = 0;
    for (const [b, l] of v) { data.set(p.view(b, l), o); o += l; }
    if (f.unix) return this.unixSendBytes(p, f, data, name, namelen);
    const dst = name ? this.readSockaddrIp(p, name) : f.peer;
    if (!dst) fail(f.sock.type === 1 ? E.ENOTCONN : E.EDESTADDRREQ);
    if (f.sock.type === 1) fail(E.ENOTCONN);
    return this.inetSend(p, f, data, dst);
  };
  P.sys_recvmsg = function (p, fd, msg, flags) {
    const f = this.sockOf(p, fd);
    msg >>>= 0;
    if (f.unix) return this.unixRecvmsg(p, f, msg, flags);
    const v = this.readIov(p, p.u32(msg + 8), p.u32(msg + 12));
    const total = v.reduce((s, x) => s + x[1], 0);
    const r = this.inetRecv(p, f, total, flags);
    if (!(r && r.data)) return r;
    let off = 0;
    for (const [base, len] of v) {
      if (off >= r.data.length) break;
      const n = Math.min(len, r.data.length - off);
      p.writeBytes(base, r.data.subarray(off, off + n));
      off += n;
    }
    const name = p.u32(msg);
    if (name) {
      const tmp = msg + 4;   // msg_namelen doubles as the in/out length
      this.writeSockaddrIn(p, name, tmp, r.src, r.port);
    }
    p.w32(msg + 20, 0);                                   // msg_controllen
    p.w32(msg + 24, r.full > r.data.length ? 0x20 : 0);   // msg_flags
    return r.data.length;
  };
  P.sys_shutdown = function (p, fd) { this.sockOf(p, fd); return 0; };
  P.sys_getsockname = function (p, fd, addr, lenp) {
    const f = this.sockOf(p, fd);
    p.zero(addr >>> 0, Math.min(16, p.u32(lenp >>> 0)));
    p.w16(addr >>> 0, f.sock.domain);
    p.w32(lenp >>> 0, f.sock.domain === AF_UNIX ? 2 : 16);
    return 0;
  };
  P.sys_getpeername = function () { return -E.ENOTCONN; };
  P.sys_setsockopt = function (p, fd, level, opt, val, len) {
    const f = this.sockOf(p, fd);
    if (level === 1 && opt === 20 && val) f.rcvTimeoutMs = p.i64(val >>> 0) * 1000 + p.i64((val >>> 0) + 8) / 1000;  // SO_RCVTIMEO
    return 0;
  };
  P.sys_getsockopt = function (p, fd, level, opt, val, lenp) {
    const f = this.sockOf(p, fd);
    let v = 0;
    if (level === 1) {
      if (opt === 3) v = f.sock.type;           // SO_TYPE
      else if (opt === 4) v = 0;                // SO_ERROR
      else if (opt === 7 || opt === 8) v = 212992;  // SO_SNDBUF/RCVBUF
      else if (opt === 39) v = f.sock.domain;   // SO_DOMAIN
    }
    if (val) p.wi32(val >>> 0, v);
    if (lenp) p.w32(lenp >>> 0, 4);
    return 0;
  };

  P.sockIoctl = function (p, f, req, arg) {
    const root = () => { if (p.euid !== 0) fail(E.EPERM); };
    const sin = (a, ip) => { p.zero(a, 16); p.w16(a, AF_INET); p.writeBytes(a + 4, Uint8Array.of(ip >>> 24, (ip >>> 16) & 255, (ip >>> 8) & 255, ip & 255)); };
    const rdIp = (a) => (p.u8[a + 4] << 24 | p.u8[a + 5] << 16 | p.u8[a + 6] << 8 | p.u8[a + 7]) >>> 0;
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
      case 0x8913: p.w16(arg + 16, this.iface(p, arg).flags); return 0;
      case 0x8914: { root(); const i = this.iface(p, arg); i.flags = (p.u16(arg + 16) & ~IFF_RUNNING) | IFF_LOOPBACK; if (i.flags & IFF_UP) i.flags |= IFF_RUNNING; return 0; }
      case 0x8915: { const i = this.iface(p, arg); if (!i.addr) fail(E.EADDRNOTAVAIL); sin(arg + 16, i.addr); return 0; }
      case 0x8916: { root(); const i = this.iface(p, arg); i.addr = rdIp(arg + 16); const a = i.addr >>> 24; i.mask = a < 128 ? 0xff000000 : a < 192 ? 0xffff0000 : 0xffffff00; i.mask >>>= 0; return 0; }
      case 0x8917: { const i = this.iface(p, arg); if (!i.addr) fail(E.EADDRNOTAVAIL); sin(arg + 16, 0); return 0; }
      case 0x8919: { const i = this.iface(p, arg); if (!i.addr) fail(E.EADDRNOTAVAIL); sin(arg + 16, i.bcast); return 0; }
      case 0x891a: { root(); this.iface(p, arg).bcast = rdIp(arg + 16); return 0; }
      case 0x891b: { const i = this.iface(p, arg); if (!i.addr) fail(E.EADDRNOTAVAIL); sin(arg + 16, i.mask); return 0; }
      case 0x891c: { root(); this.iface(p, arg).mask = rdIp(arg + 16); return 0; }
      case 0x891d: p.wi32(arg + 16, 0); this.iface(p, arg); return 0;
      case 0x8921: p.wi32(arg + 16, this.iface(p, arg).mtu); return 0;
      case 0x8922: { root(); this.iface(p, arg).mtu = p.i32(arg + 16); return 0; }
      case 0x8927: { this.iface(p, arg); p.zero(arg + 16, 16); p.w16(arg + 16, 772); return 0; }   // ARPHRD_LOOPBACK
      case 0x8933: p.wi32(arg + 16, this.iface(p, arg).index); return 0;
      case 0x8942: p.wi32(arg + 16, this.iface(p, arg).txq); return 0;
      case 0x8970: this.iface(p, arg); p.zero(arg + 16, 16); return 0;
      case 0x8910: {   // SIOCGIFNAME
        const idx = p.i32(arg + 16);
        const i = this.ifaces.find(x => x.index === idx);
        if (!i) fail(E.ENODEV);
        p.writeStr(arg, i.name, 16); return 0;
      }
      case 0x890b: case 0x890c: {   // SIOCADDRT / SIOCDELRT (struct rtentry)
        root();
        const dst = rdIp(arg + 4), gw = rdIp(arg + 20), mask = rdIp(arg + 36);
        // struct rtentry (i386): pad1@0 dst@4 gateway@20 genmask@36 flags@52 metric@64 dev@68
        const flags = p.u16(arg + 52);
        const devp = p.u32(arg + 68);
        const dev = devp ? p.str(devp, 16) : (this.ifaces.find(i => i.addr && ((gw & i.mask) === (i.addr & i.mask)))?.name);
        if (!dev || !this.ifaces.find(i => i.name === dev && (i.flags & IFF_UP))) fail(E.ENODEV);
        if (req === 0x890b) {
          if (this.routes.some(r => r.dst === dst && r.mask === mask && r.dev === dev)) fail(E.EEXIST);
          this.routes.push({ dev, dst, gw, mask, flags: flags | 1, metric: 0 });
        } else {
          const i = this.routes.findIndex(r => r.dst === dst && r.mask === mask);
          if (i < 0) fail(E.ESRCH);
          this.routes.splice(i, 1);
        }
        return 0;
      }
      case 0x541B: p.w32(arg, 0); return 0;
      case 0x5421: if (p.u32(arg)) f.flags |= O.NONBLOCK; else f.flags &= ~O.NONBLOCK; return 0;
    }
    fail(E.ENOTTY);
  };
}
