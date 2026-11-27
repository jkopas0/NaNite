// TCP (RFC 793/9293): connection state machine, sliding windows with
// window scaling, MSS negotiation, retransmission with RFC 6298 RTO
// estimation and exponential backoff, fast retransmit, slow start and
// congestion avoidance, Nagle, receiver SWS avoidance, zero-window
// probing, out-of-order reassembly, half-close, TIME_WAIT, and RSTs for
// segments that match no socket. No SACK, timestamps or urgent data.
import { E } from './constants.js';
import { fail } from './vfs.js';
import { Sock } from './inet.js';
import { hide } from './sched.js';
import {
  AF_INET, SOCK_STREAM, IPPROTO_TCP, ByteQ, rd16, rd32, wr16, wr32,
  csumPartial, csumFold, pseudoSum, seqAdd, seqDiff, seqLt, seqLe, seqGt, seqGe,
} from './netutil.js';

const FIN = 1, SYN = 2, RST = 4, PSH = 8, ACK = 16, URG = 32;
const RTO_INIT = 1000, RTO_MIN = 200, RTO_MAX = 120000;
const SYNCED = new Set(['ESTABLISHED', 'FIN_WAIT1', 'FIN_WAIT2', 'CLOSE_WAIT', 'CLOSING', 'LAST_ACK', 'TIME_WAIT']);
const RCV_CAP = 262144, SND_CAP = 262144, RCV_WSCALE = 3;
const TCP_TIMERS = { rtx: 'tcpRtxFire', tw: 'tcpDestroy', fin: 'tcpDestroy' };
const randIss = () => (Math.random() * 4294967296) >>> 0;

export function installTcp(K) {
  const P = K.prototype;

  P.tcpInit = function (s) {
    s.kind = 'tcp';
    s.tcpState = 'CLOSED';
    s.o.rcvbuf = 131072; s.o.sndbuf = 16384;
    s.rcvCap = RCV_CAP; s.sndCap = SND_CAP;
    s.rcvq = new ByteQ(4096); s.sndq = new ByteQ(4096);
    s.acceptQ = []; s.synCount = 0; s.backlog = 0;
    hide(s, 'timers', {});
    s.timerDue = {};
    s.everConnected = false;
  };
  const resetConn = (s) => {
    s.ooo = []; s.oooBytes = 0;
    s.finQueued = false; s.finAcked = false; s.finRcvd = false;
    s.sndWnd = 0; s.maxSndWnd = 0; s.sndWscale = 0; s.rcvWscale = 0; s.wsOk = false;
    s.srtt = 0; s.rttvar = 0; s.rto = RTO_INIT; s.rttSeq = null; s.rttTime = 0;
    s.retries = 0; s.backoff = 0; s.dupacks = 0;
    s.cwnd = 0; s.ssthresh = 0x7fffffff; s.recover = null;
    s.lastAdv = 0; s.softErr = 0;
    s.shutRd = false; s.shutWr = false;
    s.rcvq.clear(); s.sndq.clear();
  };

  // ---- segment output -----------------------------------------------------------------------
  P.tcpRcvWindow = function (s) {
    const max = s.wsOk ? 65535 << s.rcvWscale : 65535;
    const free = Math.min(max, Math.max(0, s.rcvCap - s.rcvq.length - s.oooBytes));
    const promised = Math.min(max, Math.max(0, seqDiff(s.lastAdv, s.rcvNxt)));
    // never shrink the window; open it only by useful amounts (SWS avoidance)
    if (free <= promised || free - promised < Math.min(s.mss || 536, s.rcvCap >> 1)) return promised;
    return free;
  };
  P.tcpXmit = function (s, flags, seq, data, synOpts = false) {
    const optLen = synOpts ? (s.synWs !== false ? 8 : 4) : 0;
    const hl = 20 + optLen;
    const seg = new Uint8Array(hl + (data ? data.length : 0));
    wr16(seg, 0, s.lport); wr16(seg, 2, s.rport);
    wr32(seg, 4, seq);
    if (flags & ACK) wr32(seg, 8, s.rcvNxt);
    seg[12] = (hl / 4) << 4; seg[13] = flags;
    let win = 0;
    if (!(flags & RST)) {
      const w = this.tcpRcvWindow(s);
      win = (flags & SYN) ? Math.min(w, 65535) : (w >>> (s.wsOk ? s.rcvWscale : 0));
      if (flags & ACK) s.lastAdv = seqAdd(s.rcvNxt, (flags & SYN) ? win : win << (s.wsOk ? s.rcvWscale : 0));
    }
    wr16(seg, 14, Math.min(win, 65535));
    if (synOpts) {
      seg[20] = 2; seg[21] = 4; wr16(seg, 22, s.advMss);
      if (s.synWs !== false) { seg[24] = 1; seg[25] = 3; seg[26] = 3; seg[27] = RCV_WSCALE; }
    }
    if (data && data.length) seg.set(data, hl);
    const ck = csumFold(csumPartial(seg, 0, seg.length, pseudoSum(s.laddr, s.raddr, IPPROTO_TCP, seg.length)));
    wr16(seg, 16, ck);
    if (flags & ACK) this.ackPending.delete(s);
    this.snmp.Tcp.OutSegs++;
    if (flags & RST) this.snmp.Tcp.OutRsts++;
    this.ipOutput(seg, { src: s.laddr, dst: s.raddr, proto: IPPROTO_TCP, ttl: s.o.ttl, tos: s.o.tos, df: true, bindDev: s.o.bindDev });
  };
  P.tcpSendAck = function (s) { try { this.tcpXmit(s, ACK, s.sndNxt); } catch {} };
  P.tcpFlushAcks = function () {
    if (!this.ackPending.size) return;
    const list = [...this.ackPending];
    this.ackPending.clear();
    for (const s of list) if (SYNCED.has(s.tcpState)) this.tcpSendAck(s);
  };
  // RST in reply to a segment that has no connection
  P.tcpRstReply = function (info, h) {
    if (h.flags & RST) return;
    const fake = { lport: h.dport, rport: h.sport, laddr: info.dst, raddr: info.src, rcvNxt: 0, o: { ttl: -1, tos: 0, bindDev: 0 } };
    try {
      if (h.flags & ACK) this.tcpXmitRaw(fake, RST, h.ack, 0);
      else this.tcpXmitRaw(fake, RST | ACK, 0, seqAdd(h.seq, h.len + ((h.flags & SYN) ? 1 : 0) + ((h.flags & FIN) ? 1 : 0)));
    } catch {}
  };
  P.tcpXmitRaw = function (s, flags, seq, ack) {
    const seg = new Uint8Array(20);
    wr16(seg, 0, s.lport); wr16(seg, 2, s.rport); wr32(seg, 4, seq); wr32(seg, 8, ack);
    seg[12] = 5 << 4; seg[13] = flags;
    wr16(seg, 16, csumFold(csumPartial(seg, 0, 20, pseudoSum(s.laddr, s.raddr, IPPROTO_TCP, 20))));
    this.snmp.Tcp.OutSegs++;
    if (flags & RST) this.snmp.Tcp.OutRsts++;
    this.ipOutput(seg, { src: s.laddr, dst: s.raddr, proto: IPPROTO_TCP, df: true });
  };

  const finSeq = (s) => seqAdd(s.sndUna, s.sndq.length);
  const finSent = (s) => s.finQueued && seqGt(s.sndNxt, finSeq(s));

  // Send whatever the windows, Nagle and the queued FIN allow.
  P.tcpOutput = function (s) {
    if (!['ESTABLISHED', 'CLOSE_WAIT', 'FIN_WAIT1', 'LAST_ACK', 'CLOSING'].includes(s.tcpState)) return;
    for (let guard = 0; guard < 4096; guard++) {
      const off = seqDiff(s.sndNxt, s.sndUna);
      const avail = s.sndq.length - off;
      const inflight = seqDiff(s.sndMax, s.sndUna);
      const wnd = Math.min(s.sndWnd, s.cwnd);
      const usable = seqDiff(seqAdd(s.sndUna, wnd), s.sndNxt);
      if (avail > 0) {
        let len = Math.min(avail, s.mss, usable);
        if (len <= 0) {
          if (s.sndWnd === 0) this.tcpArmRtx(s);         // persist: probe the zero window
          break;
        }
        const full = len === s.mss;
        const last = len === avail;
        const sendable = full || (last && (s.o.nodelay || inflight === 0 || s.finQueued)) || len >= (s.maxSndWnd >> 1) || seqLt(s.sndNxt, s.sndMax);
        if (!sendable || (s.o.cork && !full && !s.finQueued)) break;
        const withFin = s.finQueued && last && !s.finAcked;
        const data = s.sndq.peek(off, len);
        if (s.rttSeq === null && !seqLt(s.sndNxt, s.sndMax)) { s.rttSeq = seqAdd(s.sndNxt, len); s.rttTime = this.uptimeMs(); }
        try { this.tcpXmit(s, ACK | (last ? PSH : 0) | (withFin ? FIN : 0), s.sndNxt, data); }
        catch { this.tcpArmRtx(s); break; }
        s.sndNxt = seqAdd(s.sndNxt, len + (withFin ? 1 : 0));
      } else if (s.finQueued && !s.finAcked && off === s.sndq.length) {
        try { this.tcpXmit(s, ACK | FIN, s.sndNxt); } catch { this.tcpArmRtx(s); break; }
        s.sndNxt = seqAdd(s.sndNxt, 1);
      } else break;
      if (seqGt(s.sndNxt, s.sndMax)) s.sndMax = s.sndNxt;
      this.tcpArmRtx(s);
    }
  };

  // ---- timers -------------------------------------------------------------------------------------
  // Connection timers: the handle is host state, the deadline is saved
  // with the socket (s.timerDue) so a restored system re-arms it.
  P.tcpTimer = function (s, name, ms) {
    if (s.timers[name]) clearTimeout(s.timers[name]);
    s.timers[name] = null;
    delete s.timerDue[name];
    if (ms === null) return;
    s.timerDue[name] = this.uptimeMs() + ms;
    s.timers[name] = this.setTimeout(() => {
      s.timers[name] = null;
      delete s.timerDue[name];
      this[TCP_TIMERS[name]](s);
    }, Math.max(0, ms));
  };
  P.tcpArmRtx = function (s, restart = false) {
    if (s.timers.rtx && !restart) return;
    const ms = Math.min(RTO_MAX, s.rto * (1 << Math.min(s.backoff, 10)));
    this.tcpTimer(s, 'rtx', ms);
  };
  P.tcpStopRtx = function (s) { this.tcpTimer(s, 'rtx', null); };
  P.tcpRtxFire = function (s) {
    const sc = this.netSysctl;
    if (s.tcpState === 'SYN_SENT') {
      if (s.retries >= sc.tcp_syn_retries) return this.tcpAbort(s, s.softErr || E.ETIMEDOUT, false);
      s.retries++; s.backoff++;
      try { this.tcpXmit(s, SYN, s.iss, null, true); } catch {}
      this.snmp.Tcp.RetransSegs++;
      return this.tcpArmRtx(s, true);
    }
    if (s.tcpState === 'SYN_RECV') {
      if (s.retries >= sc.tcp_synack_retries) return this.tcpDestroy(s);
      s.retries++; s.backoff++;
      try { this.tcpXmit(s, SYN | ACK, s.iss, null, true); } catch {}
      this.snmp.Tcp.RetransSegs++;
      return this.tcpArmRtx(s, true);
    }
    if (!SYNCED.has(s.tcpState) || s.tcpState === 'TIME_WAIT') return;
    const outstanding = seqDiff(s.sndMax, s.sndUna) > 0;
    const pending = s.sndq.length > 0 || (s.finQueued && !s.finAcked);
    if (!outstanding && !pending) return;
    const limit = s.orphan ? 8 : sc.tcp_retries2;
    if (s.retries >= limit) return this.tcpAbort(s, s.softErr || E.ETIMEDOUT, false);
    s.retries++; s.backoff++;
    if (s.sndWnd === 0 && s.sndq.length && seqLe(s.sndMax, seqAdd(s.sndUna, 1))) {
      // persist: probe the closed window with one byte
      try { this.tcpXmit(s, ACK, s.sndUna, s.sndq.peek(0, 1)); } catch {}
      if (seqGt(seqAdd(s.sndUna, 1), s.sndMax)) s.sndMax = seqAdd(s.sndUna, 1);
      s.sndNxt = s.sndMax;
      return this.tcpArmRtx(s, true);
    }
    // timeout: collapse the window and go back to the oldest unacked byte
    const flight = Math.max(seqDiff(s.sndMax, s.sndUna), s.mss);
    s.ssthresh = Math.max(flight >> 1, 2 * s.mss);
    s.cwnd = s.mss;
    s.sndNxt = s.sndUna;
    s.rttSeq = null;
    s.dupacks = 0;
    s.recover = null;
    this.snmp.Tcp.RetransSegs++;
    this.tcpOutput(s);
    this.tcpArmRtx(s, true);
  };
  P.tcpRttSample = function (s, r) {
    if (!s.srtt) { s.srtt = r; s.rttvar = r / 2; }
    else { s.rttvar = 0.75 * s.rttvar + 0.25 * Math.abs(s.srtt - r); s.srtt = 0.875 * s.srtt + 0.125 * r; }
    s.rto = Math.min(RTO_MAX, Math.max(RTO_MIN, s.srtt + Math.max(10, 4 * s.rttvar)));
  };

  // ---- lifecycle ------------------------------------------------------------------------------
  P.tcpSetState = function (s, st) {
    s.tcpState = st;
    if (st === 'ESTABLISHED') s.everConnected = true;
    if (st === 'TIME_WAIT') {
      this.tcpStopRtx(s);
      this.tcpTimer(s, 'tw', 60000);
    }
    s.wake();
  };
  // Forget a connection. The Sock stays usable (state CLOSED) for its fd.
  P.tcpDestroy = function (s) {
    for (const n of Object.keys(s.timers)) if (s.timers[n]) { clearTimeout(s.timers[n]); s.timers[n] = null; }
    s.timerDue = {};
    this.ackPending.delete(s);
    if (s.tcpState === 'SYN_RECV' && s.parent) s.parent.synCount = Math.max(0, s.parent.synCount - 1);
    if (s.parent) { const i = s.parent.acceptQ.indexOf(s); if (i >= 0) s.parent.acceptQ.splice(i, 1); }
    s.tcpState = 'CLOSED';
    this.tcpSocks.delete(s);
    s.wake();
  };
  P.tcpAbort = function (s, err, sendRst) {
    if (sendRst && SYNCED.has(s.tcpState) && s.tcpState !== 'TIME_WAIT') {
      try { this.tcpXmitRaw(s, RST | ACK, s.sndNxt, s.rcvNxt); } catch {}
    }
    if (err) s.err = err;
    if (s.tcpState === 'SYN_SENT' || s.tcpState === 'SYN_RECV') this.snmp.Tcp.AttemptFails++;
    else if (s.tcpState === 'ESTABLISHED' || s.tcpState === 'CLOSE_WAIT') this.snmp.Tcp.EstabResets++;
    this.tcpDestroy(s);
  };

  P.tcpConnect = function (s, dst, dport) {
    const rt = this.routeOutput(dst, { bindDev: s.o.bindDev, dontroute: s.o.dontroute });
    resetConn(s);
    s.raddr = dst; s.rport = dport;
    if (!s.laddr) s.laddr = rt.src;
    if (!s.laddr) fail(E.EADDRNOTAVAIL);
    if (!s.lport) {
      const [lo, hi] = this.netSysctl.ip_local_port_range;
      const n = hi - lo + 1;
      let p = lo + Math.floor(Math.random() * n), ok = false;
      for (let i = 0; i < n; i++, p = p >= hi ? lo : p + 1) {
        if ([...this.tcpSocks].some(o => o !== s && o.lport === p && (o.tcpState === 'LISTEN' || o.boundExplicit || (o.raddr === dst && o.rport === dport && o.laddr === s.laddr)))) continue;
        s.lport = p; ok = true; break;
      }
      if (!ok) fail(E.EADDRNOTAVAIL);
    } else if ([...this.tcpSocks].some(o => o !== s && o.tcpState !== 'CLOSED' && o.tcpState !== 'LISTEN' && o.lport === s.lport && o.laddr === s.laddr && o.raddr === dst && o.rport === dport)) {
      fail(E.EADDRNOTAVAIL);
    }
    s.advMss = s.o.maxseg || (Math.min(rt.dev.mtu, 65535) - 40);
    s.mss = s.advMss;
    s.iss = randIss();
    s.sndUna = s.iss; s.sndNxt = seqAdd(s.iss, 1); s.sndMax = s.sndNxt;
    s.rcvNxt = 0;
    s.synWs = true;
    s.synTime = this.uptimeMs();
    s.connected = true;
    this.tcpSocks.add(s);
    this.tcpSetState(s, 'SYN_SENT');
    this.snmp.Tcp.ActiveOpens++;
    this.tcpXmit(s, SYN, s.iss, null, true);
    this.tcpArmRtx(s, true);
  };
  P.tcpListen = function (s, backlog) {
    if (s.tcpState !== 'CLOSED' && s.tcpState !== 'LISTEN') fail(E.EINVAL);
    if (!s.lport) this.inetAutobind(s);
    s.backlog = Math.max(1, Math.min(backlog > 0 ? backlog : 1, this.netSysctl.somaxconn));
    this.tcpSocks.add(s);
    this.tcpSetState(s, 'LISTEN');
  };
  // Last reference to the socket closed.
  P.tcpClose = function (s) {
    s.orphan = true;
    s.hasFile = false;
    s.shutRd = s.shutWr = true;
    switch (s.tcpState) {
      case 'LISTEN':
        for (const c of [...s.acceptQ]) this.tcpAbort(c, 0, true);
        for (const c of [...this.tcpSocks]) if (c.parent === s && c.tcpState === 'SYN_RECV') { c.parent = null; this.tcpAbort(c, 0, false); }
        s.acceptQ = [];
        this.tcpDestroy(s);
        return;
      case 'CLOSED': case 'SYN_SENT':
        this.tcpDestroy(s);
        return;
    }
    if ((s.o.linger && s.o.linger.on && s.o.linger.secs === 0) || s.rcvq.length > 0) {
      this.tcpAbort(s, 0, true);
      return;
    }
    if (s.tcpState === 'ESTABLISHED' || s.tcpState === 'SYN_RECV') { s.finQueued = true; this.tcpSetState(s, 'FIN_WAIT1'); this.tcpOutput(s); }
    else if (s.tcpState === 'CLOSE_WAIT') { s.finQueued = true; this.tcpSetState(s, 'LAST_ACK'); this.tcpOutput(s); }
    else if (s.tcpState === 'FIN_WAIT2') this.tcpOrphanFinWait2(s);
  };
  P.tcpOrphanFinWait2 = function (s) {
    if (s.orphan && s.tcpState === 'FIN_WAIT2') this.tcpTimer(s, 'fin', this.netSysctl.tcp_fin_timeout * 1000);
  };
  P.tcpShutdown = function (s, how) {
    if (!SYNCED.has(s.tcpState) && s.tcpState !== 'SYN_SENT' && s.tcpState !== 'SYN_RECV') fail(E.ENOTCONN);
    if (how === 0 || how === 2) { s.shutRd = true; s.wake(); }
    if (how === 1 || how === 2) {
      if (s.shutWr) return;
      s.shutWr = true;
      if (s.tcpState === 'SYN_SENT') { this.tcpDestroy(s); return; }
      if (s.tcpState === 'ESTABLISHED') { s.finQueued = true; this.tcpSetState(s, 'FIN_WAIT1'); this.tcpOutput(s); }
      else if (s.tcpState === 'CLOSE_WAIT') { s.finQueued = true; this.tcpSetState(s, 'LAST_ACK'); this.tcpOutput(s); }
      s.wake();
    }
  };

  // ---- user data ------------------------------------------------------------------------------
  // After the reader drains the queue: tell the peer once the window has
  // opened by a useful amount.
  P.tcpWindowUpdate = function (s) {
    if (!SYNCED.has(s.tcpState) || s.finRcvd) return;
    const before = Math.max(0, seqDiff(s.lastAdv, s.rcvNxt));
    if (this.tcpRcvWindow(s) > before) this.tcpSendAck(s);
  };
  // -> Uint8Array | Block
  P.tcpRecv = function (p, s, len, flags, nonblock) {
    const PEEK = 2, WAITALL = 0x100;
    if (s.tcpState === 'LISTEN') fail(E.ENOTCONN);
    if (s.rcvq.length && !s.shutRd) {
      const eof = s.finRcvd || s.tcpState === 'CLOSED';
      if ((flags & WAITALL) && !(flags & PEEK) && s.rcvq.length < Math.min(len, s.rcvCap >> 1) && !eof && !s.err && !nonblock) return this.sockWait(p, s);
      const n = Math.min(len, s.rcvq.length);
      if (flags & PEEK) return s.rcvq.peek(0, n).slice();
      const d = s.rcvq.take(n);
      this.tcpWindowUpdate(s);
      return d;
    }
    if (s.err) { const e = s.err; s.err = 0; fail(e); }
    if (s.finRcvd || s.shutRd || (s.tcpState === 'CLOSED' && s.everConnected)) return new Uint8Array(0);
    if (s.tcpState === 'CLOSED') fail(E.ENOTCONN);
    if (nonblock) fail(E.EAGAIN);
    return this.sockWait(p, s, s.o.rcvTimeo);
  };
  // -> bytes accepted | Block
  P.tcpSend = function (p, s, data, flags, nonblock) {
    const NOSIGNAL = 0x4000;
    if (s.err) { const e = s.err; s.err = 0; fail(e); }
    const st = s.tcpState;
    if (st === 'SYN_SENT' || st === 'SYN_RECV') {
      if (nonblock) fail(E.EAGAIN);
      return this.sockWait(p, s, s.o.sndTimeo);
    }
    if (s.shutWr || !(st === 'ESTABLISHED' || st === 'CLOSE_WAIT')) {
      if (!(flags & NOSIGNAL)) this.sendSignal(p, 13);
      fail(E.EPIPE);
    }
    if (!data.length) return 0;
    const space = s.sndCap - s.sndq.length;
    if (space <= 0) {
      if (nonblock) fail(E.EAGAIN);
      return this.sockWait(p, s, s.o.sndTimeo);
    }
    const n = Math.min(space, data.length);
    s.sndq.push(n === data.length ? data : data.subarray(0, n));
    this.tcpOutput(s);
    return n;
  };
  P.tcpPollMask = function (s) {
    const IN = 0x41, OUT = 0x104, ERR = 8, HUP = 0x10, RDHUP = 0x2000;
    let m = 0;
    if (s.err) m |= ERR;
    if (s.tcpState === 'LISTEN') return m | (s.acceptQ.length ? IN : 0);
    if (s.tcpState === 'CLOSED') {
      m |= HUP;
      if (s.everConnected || s.rcvq.length) m |= IN | RDHUP;
      if (s.everConnected) m |= OUT;
      return m;
    }
    if (s.tcpState === 'SYN_SENT' || s.tcpState === 'SYN_RECV') return m;
    if (s.rcvq.length || s.finRcvd || s.shutRd) m |= IN;
    if (s.finRcvd || s.shutRd) m |= RDHUP;
    if ((s.finRcvd || s.shutRd) && s.shutWr) m |= HUP;
    if (s.shutWr || s.sndCap - s.sndq.length >= Math.min(s.sndCap >> 1, 4096) || s.sndq.length === 0) m |= OUT;
    return m;
  };

  // ---- input --------------------------------------------------------------------------------------
  const parseOpts = (b, doff) => {
    const o = { mss: 0, ws: -1 };
    for (let i = 20; i < doff;) {
      const kind = b[i];
      if (kind === 0) break;
      if (kind === 1) { i++; continue; }
      const len = b[i + 1];
      if (len < 2 || i + len > doff) break;
      if (kind === 2 && len === 4) o.mss = rd16(b, i + 2);
      if (kind === 3 && len === 3) o.ws = Math.min(14, b[i + 2]);
      i += len;
    }
    return o;
  };
  P.tcpInput = function (b, info) {
    this.snmp.Tcp.InSegs++;
    if (b.length < 20) { this.snmp.Tcp.InErrs++; return; }
    const doff = (b[12] >> 4) * 4;
    if (doff < 20 || doff > b.length) { this.snmp.Tcp.InErrs++; return; }
    if (!info.dev.loopback && csumFold(csumPartial(b, 0, b.length, pseudoSum(info.src, info.dst, IPPROTO_TCP, b.length))) !== 0) { this.snmp.Tcp.InErrs++; return; }
    const h = {
      sport: rd16(b, 0), dport: rd16(b, 2), seq: rd32(b, 4), ack: rd32(b, 8),
      flags: b[13] & 0x3f, win: rd16(b, 14), data: b.subarray(doff), opts: null,
    };
    h.len = h.data.length;
    if (h.flags & SYN) h.opts = parseOpts(b, doff);
    let s = null, listener = null;
    for (const x of this.tcpSocks) {
      if (x.lport !== h.dport) continue;
      if (x.tcpState === 'LISTEN') {
        if ((!x.laddr || x.laddr === info.dst) && (!x.o.bindDev || x.o.bindDev === info.dev.index)) {
          if (!listener || x.laddr) listener = x;
        }
      } else if (x.tcpState !== 'CLOSED' && x.rport === h.sport && x.raddr === info.src && x.laddr === info.dst) { s = x; break; }
    }
    if (s && s.tcpState === 'TIME_WAIT' && (h.flags & SYN) && !(h.flags & ACK) && listener && seqGt(h.seq, s.rcvNxt)) {
      this.tcpDestroy(s);
      s = null;
    }
    if (!s) {
      if (listener) return this.tcpListenInput(listener, h, info);
      return this.tcpRstReply(info, h);
    }
    if (s.tcpState === 'SYN_SENT') return this.tcpSynSentInput(s, h, info);
    this.tcpSyncedInput(s, h, info);
  };

  P.tcpListenInput = function (l, h, info) {
    if (h.flags & RST) return;
    if (h.flags & ACK) return this.tcpRstReply(info, h);
    if (!(h.flags & SYN)) return;
    if (l.acceptQ.length + l.synCount >= l.backlog) return;     // queue full: drop, the peer retries
    const c = new Sock(this, AF_INET, SOCK_STREAM, IPPROTO_TCP, l.uid);
    this.tcpInit(c);
    resetConn(c);
    Object.assign(c.o, { nodelay: l.o.nodelay, keepalive: l.o.keepalive, linger: l.o.linger, rcvbuf: l.o.rcvbuf, sndbuf: l.o.sndbuf, ttl: l.o.ttl, tos: l.o.tos, maxseg: l.o.maxseg, bindDev: l.o.bindDev });
    c.rcvCap = l.rcvCap; c.sndCap = l.sndCap;
    c.parent = l; c.child = true;
    c.laddr = info.dst; c.lport = h.dport; c.raddr = info.src; c.rport = h.sport;
    c.connected = true;
    c.irs = h.seq; c.rcvNxt = seqAdd(h.seq, 1); c.lastAdv = c.rcvNxt;
    let rt;
    try { rt = this.routeOutput(info.src, { bindDev: l.o.bindDev }); } catch { return; }
    c.advMss = l.o.maxseg || (Math.min(rt.dev.mtu, 65535) - 40);
    c.mss = Math.min(c.advMss, h.opts.mss || 536);
    c.synWs = h.opts.ws >= 0;
    if (c.synWs) { c.wsOk = true; c.sndWscale = h.opts.ws; c.rcvWscale = RCV_WSCALE; }
    c.sndWnd = h.win; c.maxSndWnd = h.win; c.sndWl1 = h.seq; c.sndWl2 = 0;
    c.iss = randIss();
    c.sndUna = c.iss; c.sndNxt = seqAdd(c.iss, 1); c.sndMax = c.sndNxt;
    c.cwnd = 10 * c.mss;
    c.tcpState = 'SYN_RECV';
    l.synCount++;
    this.tcpSocks.add(c);
    this.snmp.Tcp.PassiveOpens++;
    try { this.tcpXmit(c, SYN | ACK, c.iss, null, true); } catch {}
    this.tcpArmRtx(c, true);
  };

  P.tcpSynSentInput = function (s, h, info) {
    if (h.flags & ACK) {
      if (!(seqGt(h.ack, s.iss) && seqLe(h.ack, s.sndMax))) {
        if (!(h.flags & RST)) this.tcpRstReply(info, h);
        return;
      }
    }
    if (h.flags & RST) {
      if (h.flags & ACK) this.tcpAbort(s, E.ECONNREFUSED, false);
      return;
    }
    if (!(h.flags & SYN)) return;
    s.irs = h.seq; s.rcvNxt = seqAdd(h.seq, 1); s.lastAdv = s.rcvNxt;
    s.mss = Math.min(s.advMss, h.opts.mss || 536);
    if (h.opts.ws >= 0) { s.wsOk = true; s.sndWscale = h.opts.ws; s.rcvWscale = RCV_WSCALE; }
    s.cwnd = 10 * s.mss;
    if (h.flags & ACK) {
      s.sndUna = h.ack;
      s.sndWnd = h.win; s.maxSndWnd = h.win; s.sndWl1 = h.seq; s.sndWl2 = h.ack;
      if (s.backoff === 0) this.tcpRttSample(s, this.uptimeMs() - (s.synTime ?? this.uptimeMs()));
      s.retries = 0; s.backoff = 0;
      this.tcpStopRtx(s);
      this.tcpSetState(s, 'ESTABLISHED');
      this.tcpSendAck(s);
      if (h.len || (h.flags & FIN)) this.tcpData(s, { ...h, seq: seqAdd(h.seq, 1) });
      this.tcpOutput(s);
    } else {
      this.tcpSetState(s, 'SYN_RECV');
      s.synWs = h.opts.ws >= 0;
      try { this.tcpXmit(s, SYN | ACK, s.iss, null, true); } catch {}
      this.tcpArmRtx(s, true);
    }
  };

  P.tcpSyncedInput = function (s, h, info) {
    let seq = h.seq;
    if (h.flags & SYN) seq = seqAdd(seq, 1);       // retransmitted SYN-ACK data starts after the SYN
    const segLen = h.len + ((h.flags & FIN) ? 1 : 0);
    const wnd = Math.max(0, seqDiff(s.lastAdv, s.rcvNxt));
    // acceptability (RFC 9293 3.10.7.4)
    let ok;
    if (segLen === 0) ok = wnd === 0 ? seq === s.rcvNxt : (seqGe(seq, s.rcvNxt) && seqLt(seq, seqAdd(s.rcvNxt, wnd))) || seq === s.rcvNxt;
    else ok = wnd > 0 && ((seqGe(seq, s.rcvNxt) && seqLt(seq, seqAdd(s.rcvNxt, wnd))) ||
      (seqGe(seqAdd(seq, segLen - 1), s.rcvNxt) && seqLt(seqAdd(seq, segLen - 1), seqAdd(s.rcvNxt, wnd))));
    if (!ok && segLen > 0 && seqLt(seq, s.rcvNxt) && seqGe(seqAdd(seq, segLen), s.rcvNxt)) ok = true;   // overlaps rcv_nxt
    if (!ok) {
      if (s.tcpState === 'TIME_WAIT' && (h.flags & FIN)) this.tcpTimer(s, 'tw', 60000);
      if (!(h.flags & RST)) this.tcpSendAck(s);
      return;
    }
    if (h.flags & RST) {
      if (s.tcpState === 'SYN_RECV' && s.child) return this.tcpDestroy(s);
      if (s.tcpState === 'SYN_RECV') return this.tcpAbort(s, E.ECONNREFUSED, false);
      if (['CLOSING', 'LAST_ACK', 'TIME_WAIT'].includes(s.tcpState)) return this.tcpDestroy(s);
      return this.tcpAbort(s, s.tcpState === 'CLOSE_WAIT' ? E.EPIPE : E.ECONNRESET, false);
    }
    if ((h.flags & SYN) && s.tcpState !== 'SYN_RECV') {
      this.tcpSendAck(s);                            // challenge ACK
      return;
    }
    if (!(h.flags & ACK)) return;

    if (s.tcpState === 'SYN_RECV') {
      if (!(seqGt(h.ack, s.sndUna) && seqLe(h.ack, s.sndMax))) return this.tcpRstReply(info, h);
      s.sndUna = h.ack;
      s.sndWnd = h.win << s.sndWscale; s.maxSndWnd = s.sndWnd; s.sndWl1 = h.seq; s.sndWl2 = h.ack;
      s.retries = 0; s.backoff = 0;
      this.tcpStopRtx(s);
      this.tcpSetState(s, 'ESTABLISHED');
      const l = s.parent;
      if (l) {
        l.synCount = Math.max(0, l.synCount - 1);
        if (l.tcpState === 'LISTEN') { l.acceptQ.push(s); l.wake(); }
        else { s.parent = null; return this.tcpAbort(s, 0, true); }
      } else s.wake();
    }

    // ACK processing
    if (seqGt(h.ack, s.sndMax)) { this.tcpSendAck(s); return; }
    if (seqGt(h.ack, s.sndUna)) {
      const acked = seqDiff(h.ack, s.sndUna);
      const dataAcked = Math.min(acked, s.sndq.length);
      const wasFinSent = finSent(s);
      s.sndq.drop(dataAcked);
      s.sndUna = h.ack;
      if (wasFinSent && acked > dataAcked) s.finAcked = true;
      if (seqLt(s.sndNxt, s.sndUna)) s.sndNxt = s.sndUna;
      if (s.rttSeq !== null && seqGe(h.ack, s.rttSeq)) { this.tcpRttSample(s, this.uptimeMs() - s.rttTime); s.rttSeq = null; }
      s.retries = 0; s.backoff = 0;
      if (s.recover !== null && s.recover !== undefined) {
        if (seqGe(h.ack, s.recover)) {                 // all of the loss window is repaired
          s.recover = null;
          s.cwnd = s.ssthresh;
        } else {
          // NewReno partial ACK (RFC 6582): the next hole is lost too
          const len = Math.min(s.mss, s.sndq.length);
          if (len > 0) { try { this.tcpXmit(s, ACK, s.sndUna, s.sndq.peek(0, len)); } catch {} this.snmp.Tcp.RetransSegs++; }
          s.cwnd = Math.max(s.mss, s.cwnd - acked + s.mss);
        }
      } else if (s.cwnd < s.ssthresh) s.cwnd += Math.min(acked, s.mss);
      else s.cwnd += Math.max(1, Math.floor(s.mss * s.mss / s.cwnd));
      s.cwnd = Math.min(s.cwnd, 1 << 30);
      s.dupacks = 0;
      if (seqDiff(s.sndMax, s.sndUna) > 0) this.tcpArmRtx(s, true); else this.tcpStopRtx(s);
      s.wake();
    } else if (h.ack === s.sndUna && h.len === 0 && !(h.flags & FIN) && (h.win << s.sndWscale) === s.sndWnd && seqDiff(s.sndMax, s.sndUna) > 0) {
      if (++s.dupacks === 3 && (s.recover === null || s.recover === undefined)) {
        s.recover = s.sndMax;
        const flight = seqDiff(s.sndMax, s.sndUna);
        s.ssthresh = Math.max(flight >> 1, 2 * s.mss);
        const len = Math.min(s.mss, s.sndq.length);
        if (len > 0) { try { this.tcpXmit(s, ACK, s.sndUna, s.sndq.peek(0, len)); } catch {} this.snmp.Tcp.RetransSegs++; }
        s.cwnd = s.ssthresh + 3 * s.mss;
        s.rttSeq = null;
      } else if (s.dupacks > 3 && s.recover !== null && s.recover !== undefined) s.cwnd += s.mss;
    }
    // window update
    if (seqLt(s.sndWl1, h.seq) || (s.sndWl1 === h.seq && seqLe(s.sndWl2, h.ack))) {
      const was = s.sndWnd;
      s.sndWnd = h.win << s.sndWscale;
      s.sndWl1 = h.seq; s.sndWl2 = h.ack;
      if (s.sndWnd > s.maxSndWnd) s.maxSndWnd = s.sndWnd;
      if (s.sndWnd === 0) s.retries = 0;
      if (was === 0 && s.sndWnd > 0) { s.backoff = 0; s.retries = 0; s.sndNxt = s.sndUna; s.wake(); }   // resend from any dropped probe
    }
    // our FIN acknowledged?
    if (s.finAcked) {
      if (s.tcpState === 'FIN_WAIT1') { this.tcpSetState(s, 'FIN_WAIT2'); this.tcpOrphanFinWait2(s); }
      else if (s.tcpState === 'CLOSING') this.tcpSetState(s, 'TIME_WAIT');
      else if (s.tcpState === 'LAST_ACK') { this.tcpDestroy(s); return; }
    }
    if (s.tcpState === 'TIME_WAIT') {
      if (h.flags & FIN) { this.tcpSendAck(s); this.tcpTimer(s, 'tw', 60000); }
      return;
    }
    if ((h.flags & FIN) && s.finRcvd && seqLt(seq, s.rcvNxt)) this.tcpSendAck(s);   // retransmitted FIN
    else if (h.len || (h.flags & FIN)) this.tcpData(s, { ...h, seq });
    this.tcpOutput(s);
  };

  // Accept in-window data and FIN.
  P.tcpData = function (s, h) {
    const st = s.tcpState;
    if (!(st === 'ESTABLISHED' || st === 'FIN_WAIT1' || st === 'FIN_WAIT2')) return;
    let { seq, data } = h;
    let fin = (h.flags & FIN) !== 0;
    if (data.length && s.orphan) {
      // data for a socket nobody can read any more
      this.tcpAbort(s, 0, true);
      return;
    }
    if (seqLt(seq, s.rcvNxt)) {
      const cut = seqDiff(s.rcvNxt, seq);
      if (cut > data.length) fin = false;             // the FIN too is old
      data = data.subarray(Math.min(cut, data.length));
      seq = s.rcvNxt;
    }
    const room = Math.max(0, seqDiff(seqAdd(s.rcvNxt, Math.max(this.tcpWindowRoom(s), 0)), seq));
    if (data.length > room) { data = data.subarray(0, room); fin = false; }
    let ackNow = false;
    if (seq === s.rcvNxt) {
      if (data.length) {
        s.rcvq.push(data);
        s.rcvNxt = seqAdd(s.rcvNxt, data.length);
      }
      if (fin) this.tcpFinRcvd(s);
      // pull in queued out-of-order segments
      if (s.ooo.length) {
        ackNow = true;
        s.ooo.sort((a, b) => seqDiff(a.seq, b.seq));
        while (s.ooo.length && seqLe(s.ooo[0].seq, s.rcvNxt) && !s.finRcvd) {
          const o = s.ooo.shift();
          s.oooBytes -= o.data.length;
          const skip = seqDiff(s.rcvNxt, o.seq);
          if (skip < o.data.length) { s.rcvq.push(o.data.subarray(skip)); s.rcvNxt = seqAdd(s.rcvNxt, o.data.length - skip); }
          if (o.fin && seqAdd(o.seq, o.data.length) === s.rcvNxt) this.tcpFinRcvd(s);
        }
      }
      if (data.length || s.rcvq.length) s.wake();
    } else if (data.length || fin) {
      if (!s.ooo.some(o => o.seq === seq && o.data.length >= data.length)) {
        s.ooo.push({ seq, data: data.slice(), fin });
        s.oooBytes += data.length;
      }
      ackNow = true;                                  // duplicate ACK tells the sender
    }
    if (ackNow || fin) this.tcpSendAck(s);
    else if (data.length) this.ackPending.add(s);
  };
  P.tcpWindowRoom = function (s) { return Math.max(0, s.rcvCap - s.rcvq.length - s.oooBytes, seqDiff(s.lastAdv, s.rcvNxt)); };
  P.tcpFinRcvd = function (s) {
    if (s.finRcvd) return;
    s.finRcvd = true;
    s.rcvNxt = seqAdd(s.rcvNxt, 1);
    if (s.tcpState === 'ESTABLISHED') this.tcpSetState(s, 'CLOSE_WAIT');
    else if (s.tcpState === 'FIN_WAIT1') this.tcpSetState(s, s.finAcked ? 'TIME_WAIT' : 'CLOSING');
    else if (s.tcpState === 'FIN_WAIT2') this.tcpSetState(s, 'TIME_WAIT');
    s.wake();                                         // the caller ACKs
  };

  // ICMP error about a segment we sent
  P.tcpErr = function (e) {
    const sport = rd16(e.l4, 0), dport = rd16(e.l4, 2);
    for (const s of this.tcpSocks) {
      if (s.lport !== sport || s.rport !== dport || s.raddr !== e.idst || s.laddr !== e.isrc) continue;
      if (e.type === 3 && e.code === 4) return;          // fragmentation needed: segments are DF and small
      if ((s.tcpState === 'SYN_SENT' || s.tcpState === 'SYN_RECV') && e.fatal) {
        if (s.tcpState === 'SYN_RECV' && s.child) return this.tcpDestroy(s);
        return this.tcpAbort(s, e.err, false);
      }
      s.softErr = e.err;
      if (s.o.recverr) { s.err = e.err; s.wake(); }
      return;
    }
  };
}
