// Terminal device with a Linux-style line discipline (n_tty subset):
// canonical editing, echo, signal characters, termios and job control.
import { E, SIG, TC, TERMIOS as T, POLL } from './constants.js';
import { fail } from './vfs.js';
import { WaitQueue, Block } from './sched.js';

const INIT_CC = [3, 28, 127, 21, 4, 0, 1, 0, 17, 19, 26, 0, 18, 15, 23, 22, 0];
const EOF_MARK = -1;

export class Tty {
  constructor(kernel, name, index, out) {
    this.kernel = kernel;
    this.name = name;
    this.index = index;
    this.out = out;                // (Uint8Array) => void
    this.iflag = T.ICRNL | T.IXON | T.IUTF8;
    this.oflag = T.OPOST | T.ONLCR;
    this.cflag = T.B38400 | T.CS8 | T.CREAD | T.HUPCL;
    this.lflag = T.ISIG | T.ICANON | T.ECHO | T.ECHOE | T.ECHOK | T.ECHOCTL | T.ECHOKE | T.IEXTEN;
    this.lineDisc = 0;
    this.cc = new Uint8Array(T.NCCS);
    this.cc.set(INIT_CC);
    this.rows = 25; this.cols = 80;
    this.rbuf = [];                // committed input (numbers; EOF_MARK)
    this.nlines = 0;               // delimiters in rbuf (canonical)
    this.edit = [];                // canonical line being edited
    this.lnext = false;
    this.readQ = new WaitQueue();
    this.pgrp = 0;
    this.session = 0;
    this.outStopped = false;
    this.column = 0;
  }

  get canon() { return (this.lflag & T.ICANON) !== 0; }

  // ---- output ---------------------------------------------------------------
  opost(bytes) {
    if (!(this.oflag & T.OPOST)) return bytes;
    let extra = 0;
    for (const b of bytes) if (b === 10 && (this.oflag & T.ONLCR)) extra++;
    if (!extra && !(this.oflag & (T.OCRNL | T.OLCUC))) return bytes;
    const o = new Uint8Array(bytes.length + extra);
    let j = 0;
    for (let b of bytes) {
      if (b === 10 && (this.oflag & T.ONLCR)) { o[j++] = 13; o[j++] = 10; continue; }
      if (b === 13 && (this.oflag & T.OCRNL)) b = 10;
      if ((this.oflag & T.OLCUC) && b >= 97 && b <= 122) b -= 32;
      o[j++] = b;
    }
    return o.subarray(0, j);
  }
  write(bytes) { this.out(this.opost(bytes)); return bytes.length; }

  echoByte(c) {
    if (!(this.lflag & T.ECHO)) {
      if (c === 10 && (this.lflag & T.ECHONL)) this.out(this.opost(Uint8Array.of(10)));
      return;
    }
    if ((this.lflag & T.ECHOCTL) && (c < 32 || c === 127) && c !== 10 && c !== 9) {
      this.out(Uint8Array.of(94, c === 127 ? 63 : c + 64));
    } else {
      this.out(this.opost(Uint8Array.of(c)));
    }
  }

  // ---- input from the host terminal -------------------------------------------
  input(bytes) {
    const cc = this.cc;
    for (let c of bytes) {
      if (this.iflag & T.ISTRIP) c &= 0x7f;
      if (this.lnext) {
        this.lnext = false;
        this.addChar(c, true);
        continue;
      }
      if (c === 13) {
        if (this.iflag & T.IGNCR) continue;
        if (this.iflag & T.ICRNL) c = 10;
      } else if (c === 10 && (this.iflag & T.INLCR)) c = 13;

      if (this.lflag & T.ISIG) {
        let sig = 0;
        if (c === cc[T.VINTR] && c) sig = SIG.INT;
        else if (c === cc[T.VQUIT] && c) sig = SIG.QUIT;
        else if (c === cc[T.VSUSP] && c) sig = SIG.TSTP;
        if (sig) {
          if (!(this.lflag & T.NOFLSH)) { this.rbuf = []; this.nlines = 0; this.edit = []; }
          this.echoByte(c);
          if (this.pgrp) this.kernel.signalPgrp(this.pgrp, sig);
          continue;
        }
      }
      if (this.iflag & T.IXON) {
        if (c === cc[T.VSTOP] && c) { this.outStopped = true; continue; }
        if (c === cc[T.VSTART] && c) { this.outStopped = false; continue; }
      }
      if (this.canon) {
        if (c === cc[T.VERASE] && c) { this.erase(1); continue; }
        if (c === cc[T.VKILL] && c) { this.erase(2); continue; }
        if ((this.lflag & T.IEXTEN) && c === cc[T.VWERASE] && c) { this.erase(3); continue; }
        if ((this.lflag & T.IEXTEN) && c === cc[T.VLNEXT] && c) {
          this.lnext = true;
          if (this.lflag & T.ECHO) this.out(Uint8Array.of(94, 8));
          continue;
        }
        if ((this.lflag & T.IEXTEN) && c === cc[T.VREPRINT] && c) {
          this.echoByte(c); this.out(this.opost(Uint8Array.of(10)));
          for (const b of this.edit) this.echoByte(b);
          continue;
        }
        if (c === cc[T.VEOF] && c) {
          this.rbuf.push(...this.edit, EOF_MARK);
          this.edit = [];
          this.nlines++;
          continue;
        }
      }
      this.addChar(c, false);
    }
    this.readQ.wakeAll(this.kernel);
  }

  addChar(c, literal) {
    if (this.canon) {
      const isDelim = c === 10 || (!literal && ((c === this.cc[T.VEOL] && c) || (c === this.cc[T.VEOL2] && c)));
      if (this.edit.length >= 4095 && !isDelim) return;
      this.echoByte(c);
      this.edit.push(c);
      if (isDelim) {
        this.rbuf.push(...this.edit);
        this.edit = [];
        this.nlines++;
      }
    } else {
      this.echoByte(c);
      this.rbuf.push(c);
    }
  }

  // kind: 1 erase char, 2 kill line, 3 erase word
  erase(kind) {
    const echo = (this.lflag & T.ECHO) !== 0;
    const eraseOne = () => {
      if (!this.edit.length) return false;
      // drop a whole UTF-8 sequence
      let c = this.edit.pop();
      if (this.iflag & T.IUTF8) while ((c & 0xc0) === 0x80 && this.edit.length) c = this.edit.pop();
      if (echo) {
        if (this.lflag & T.ECHOE || kind !== 1) {
          const ctl = (this.lflag & T.ECHOCTL) && (c < 32 || c === 127) && c !== 9;
          this.out(ctl ? Uint8Array.of(8, 8, 32, 32, 8, 8) : Uint8Array.of(8, 32, 8));
        } else {
          this.echoByte(this.cc[T.VERASE]);
        }
      }
      return true;
    };
    if (kind === 1) { eraseOne(); return; }
    if (kind === 2) {
      if (!(this.lflag & T.ECHOKE) && echo) {
        this.echoByte(this.cc[T.VKILL]);
        if (this.lflag & T.ECHOK) this.out(this.opost(Uint8Array.of(10)));
        this.edit = [];
        return;
      }
      while (eraseOne());
      return;
    }
    // word erase: skip spaces, then non-spaces
    while (this.edit.length && (this.edit[this.edit.length - 1] === 32 || this.edit[this.edit.length - 1] === 9)) eraseOne();
    while (this.edit.length && this.edit[this.edit.length - 1] !== 32 && this.edit[this.edit.length - 1] !== 9) eraseOne();
  }

  available() {
    if (this.canon) {
      if (!this.nlines) return 0;
      let n = 0;
      for (const c of this.rbuf) { if (c === EOF_MARK) break; n++; if (c === 10) break; }
      return n;
    }
    return this.rbuf.filter(c => c !== EOF_MARK).length;
  }
  readable() { return this.canon ? this.nlines > 0 : this.rbuf.length > 0; }

  // Remove and return up to len bytes, or null if a reader must wait.
  take(len) {
    if (this.canon) {
      if (!this.nlines) return null;
      const out = [];
      while (out.length < len && this.rbuf.length) {
        const c = this.rbuf[0];
        if (c === EOF_MARK) {
          if (out.length === 0) { this.rbuf.shift(); this.nlines--; }
          break;
        }
        this.rbuf.shift();
        out.push(c);
        if (c === 10 || (c && (c === this.cc[T.VEOL] || c === this.cc[T.VEOL2]))) { this.nlines--; break; }
      }
      return Uint8Array.from(out);
    }
    const data = this.rbuf.filter(c => c !== EOF_MARK);
    const vmin = this.cc[T.VMIN], vtime = this.cc[T.VTIME];
    if (data.length === 0 && (vmin > 0 || vtime > 0)) return null;
    if (vmin > 0 && vtime === 0 && data.length < Math.min(vmin, len)) return null;
    const n = Math.min(len, data.length);
    this.rbuf = data.slice(n);
    return Uint8Array.from(data.slice(0, n));
  }

  flushInput() { this.rbuf = []; this.nlines = 0; this.edit = []; }

  setTermios(p, a) {
    const wasCanon = this.canon;
    this.iflag = p.u32(a); this.oflag = p.u32(a + 4); this.cflag = p.u32(a + 8); this.lflag = p.u32(a + 12);
    this.lineDisc = p.u8[a + 16];
    this.cc.set(p.bytes(a + 17, 19).subarray(0, 19));
    if (wasCanon && !this.canon && this.edit.length) { this.rbuf.push(...this.edit); this.edit = []; }
    if (!wasCanon && this.canon) {
      this.nlines = this.rbuf.filter(c => c === 10 || c === EOF_MARK).length;
    }
    this.readQ.wakeAll(this.kernel);
  }
  getTermios(p, a) {
    p.zero(a, 60);
    p.w32(a, this.iflag); p.w32(a + 4, this.oflag); p.w32(a + 8, this.cflag); p.w32(a + 12, this.lflag);
    p.w8(a + 16, this.lineDisc);
    p.writeBytes(a + 17, this.cc.subarray(0, 32));
    p.w32(a + 52, 15); p.w32(a + 56, 15);   // B38400
  }

  resize(rows, cols) {
    if (rows === this.rows && cols === this.cols) return;
    this.rows = rows; this.cols = cols;
    if (this.pgrp) this.kernel.signalPgrp(this.pgrp, SIG.WINCH);
  }
}

// File operations for a tty opened by a process.
const bitOf = (s) => 1n << BigInt(s - 1);

function bgCheck(k, p, tty, sig) {
  // Background process accessing its controlling terminal.
  if (p.ctty !== tty || !tty.pgrp || p.pgid === tty.pgrp) return 0;
  const ignored = p.sigactions[sig].handler === 1 || (p.sigmask & bitOf(sig));
  if (sig === SIG.TTOU && !(tty.lflag & T.TOSTOP)) return 0;
  if (ignored) return sig === SIG.TTIN ? -E.EIO : 0;
  k.signalPgrp(p.pgid, sig);
  return 1;
}

export const ttyOps = {
  read(k, p, f, len) {
    const tty = f.tty;
    const bg = bgCheck(k, p, tty, SIG.TTIN);
    if (bg < 0) fail(-bg);
    if (bg > 0) return k.block([tty.readQ]);
    if (len === 0) return new Uint8Array(0);
    const data = tty.take(len);
    if (data === null) {
      if (f.flags & 0o4000) fail(E.EAGAIN);
      const vtime = tty.cc[T.VTIME];
      if (!tty.canon && vtime > 0) {
        // VTIME: wait at most vtime/10 s for the first byte
        if (!p.sysState) p.sysState = { deadline: k.uptimeMs() + vtime * 100 };
        const left = p.sysState.deadline - k.uptimeMs();
        if (left <= 0) return new Uint8Array(0);
        return k.block([tty.readQ], left);
      }
      return k.block([tty.readQ]);
    }
    return data;
  },
  write(k, p, f, bytes) {
    const tty = f.tty;
    const bg = bgCheck(k, p, tty, SIG.TTOU);
    if (bg > 0) return k.block([tty.readQ]);
    return tty.write(bytes);
  },
  poll(k, p, f) {
    const tty = f.tty;
    return { mask: (tty.readable() ? POLL.IN | POLL.RDNORM : 0) | POLL.OUT | POLL.WRNORM, queues: [tty.readQ] };
  },
  ioctl(k, p, f, req, arg) {
    const tty = f.tty;
    switch (req >>> 0) {
      case TC.TCGETS: tty.getTermios(p, arg); return 0;
      case TC.TCSETS: case TC.TCSETSW: tty.setTermios(p, arg); return 0;
      case TC.TCSETSF: tty.flushInput(); tty.setTermios(p, arg); return 0;
      case TC.TIOCGWINSZ:
        p.w16(arg, tty.rows); p.w16(arg + 2, tty.cols); p.w16(arg + 4, 0); p.w16(arg + 6, 0); return 0;
      case TC.TIOCSWINSZ: tty.resize(p.u16(arg), p.u16(arg + 2)); return 0;
      case TC.FIONREAD: p.w32(arg, tty.available()); return 0;
      case TC.TCFLSH: if (arg === 0 || arg === 2) tty.flushInput(); return 0;
      case TC.TCSBRK: case TC.TCSBRKP: case TC.TCXONC: return 0;
      case TC.TIOCOUTQ: p.w32(arg, 0); return 0;
      case TC.TIOCSTI: if (p.euid !== 0 && p.ctty !== tty) fail(E.EPERM); tty.input(Uint8Array.of(p.u8[arg])); return 0;
      case TC.TIOCGPGRP:
        if (p.ctty !== tty) fail(E.ENOTTY);
        p.w32(arg, tty.pgrp || 0); return 0;
      case TC.TIOCSPGRP: {
        if (p.ctty !== tty || tty.session !== p.sid) fail(E.ENOTTY);
        const pg = p.i32(arg);
        if (pg < 0) fail(E.EINVAL);
        if (![...k.procs.values()].some(q => q.pgid === pg && q.sid === p.sid && q.state !== 'Z')) fail(E.EPERM);
        if (tty.pgrp && p.pgid !== tty.pgrp) {
          const ign = p.sigactions[SIG.TTOU].handler === 1 || (p.sigmask & bitOf(SIG.TTOU));
          if (!ign) { k.signalPgrp(p.pgid, SIG.TTOU); return k.block([tty.readQ]); }
        }
        tty.pgrp = pg; return 0;
      }
      case TC.TIOCGSID:
        if (p.ctty !== tty || !tty.session) fail(E.ENOTTY);
        p.w32(arg, tty.session); return 0;
      case TC.TIOCSCTTY: {
        if (p.ctty === tty) return 0;
        if (p.sid !== p.pid || p.ctty) fail(E.EPERM);
        if (tty.session && tty.session !== p.sid) {
          if (!(arg === 1 && p.euid === 0)) fail(E.EPERM);
          for (const q of k.procs.values()) if (q.ctty === tty) q.ctty = null;
        }
        tty.session = p.sid; tty.pgrp = p.pgid; p.ctty = tty;
        return 0;
      }
      case TC.TIOCNOTTY:
        if (p.ctty !== tty) fail(E.ENOTTY);
        if (p.sid === p.pid) {
          const fg = tty.pgrp;
          tty.session = 0; tty.pgrp = 0;
          if (fg) { k.signalPgrp(fg, SIG.HUP); k.signalPgrp(fg, SIG.CONT); }
          for (const q of k.procs.values()) if (q.sid === p.sid) q.ctty = null;
        } else p.ctty = null;
        return 0;
      case TC.TIOCGETD: p.w32(arg, tty.lineDisc); return 0;
      case TC.TIOCEXCL: case TC.TIOCNXCL: return 0;
      case TC.TIOCMGET: p.w32(arg, 0); return 0;
      case TC.TIOCLINUX: {
        const sub = p.u8[arg];
        if (sub === 12) { p.w8(arg, tty.index > 0 ? tty.index : 1); return 0; }  // TIOCL_GETFGCONSOLE (0-based index+1? see below)
        return 0;
      }
      // Virtual console ioctls (busybox chvt/openvt/deallocvt/fgconsole/loadkmap...)
      case TC.KDGKBTYPE: if (!tty.isVt) fail(E.ENOTTY); p.w8(arg, 2); return 0;     // KB_101
      case TC.KDGETMODE: if (!tty.isVt) fail(E.ENOTTY); p.w32(arg, tty.kdmode || 0); return 0;
      case TC.KDSETMODE: if (!tty.isVt) fail(E.ENOTTY); tty.kdmode = arg; return 0;
      case TC.KDGKBMODE: if (!tty.isVt) fail(E.ENOTTY); p.w32(arg, tty.kbmode ?? 3); return 0;  // K_UNICODE
      case TC.KDSKBMODE: if (!tty.isVt) fail(E.ENOTTY); tty.kbmode = arg; return 0;
      case TC.KDGKBENT: if (!tty.isVt) fail(E.ENOTTY); p.w16(arg + 2, 0); return 0;
      case TC.KDSKBENT: case TC.KDSKBLED: case TC.KDSETLED: case TC.PIO_FONT: case TC.KDFONTOP:
        if (!tty.isVt) fail(E.ENOTTY); return 0;
      case TC.KDGKBLED: case TC.KDGETLED: if (!tty.isVt) fail(E.ENOTTY); p.w8(arg, 0); return 0;
      case TC.VT_OPENQRY: if (!tty.isVt) fail(E.ENOTTY); p.w32(arg, k.vtOpenQuery?.() ?? 2); return 0;
      case TC.VT_GETSTATE:
        if (!tty.isVt) fail(E.ENOTTY);
        p.w16(arg, k.activeVt || 1); p.w16(arg + 2, 0); p.w16(arg + 4, k.vtStateMask?.() ?? 0b11); return 0;
      case TC.VT_GETMODE: if (!tty.isVt) fail(E.ENOTTY); p.zero(arg, 8); return 0;
      case TC.VT_SETMODE: case TC.VT_RELDISP: case TC.VT_DISALLOCATE:
        if (!tty.isVt) fail(E.ENOTTY); return 0;
      case TC.VT_ACTIVATE: if (!tty.isVt) fail(E.ENOTTY); k.switchVt?.(arg); return 0;
      case TC.VT_WAITACTIVE: if (!tty.isVt) fail(E.ENOTTY); return 0;
      case TC.FIONBIO: if (p.u32(arg)) f.flags |= 0o4000; else f.flags &= ~0o4000; return 0;
    }
    fail(E.ENOTTY);
  },
  close(k, f) {},
};
