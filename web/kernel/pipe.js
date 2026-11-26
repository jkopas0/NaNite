// Pipes and FIFOs.
import { E, SIG, POLL, O } from './constants.js';
import { fail } from './vfs.js';
import { WaitQueue } from './sched.js';

export const PIPE_BUF = 4096;

export class Pipe {
  constructor(capacity = 65536) {
    this.cap = capacity;
    this.buf = new Uint8Array(capacity);
    this.head = 0;      // read position
    this.len = 0;
    this.readers = 0;
    this.writers = 0;
    this.readQ = new WaitQueue();
    this.writeQ = new WaitQueue();
    this.openQ = new WaitQueue();   // FIFO open rendezvous
    this.rOpens = 0; this.wOpens = 0;
  }
  readBytes(n) {
    n = Math.min(n, this.len);
    const out = new Uint8Array(n);
    const first = Math.min(n, this.cap - this.head);
    out.set(this.buf.subarray(this.head, this.head + first));
    if (n > first) out.set(this.buf.subarray(0, n - first), first);
    this.head = (this.head + n) % this.cap;
    this.len -= n;
    if (this.len === 0) this.head = 0;
    return out;
  }
  writeBytes(bytes) {
    const n = Math.min(bytes.length, this.cap - this.len);
    let tail = (this.head + this.len) % this.cap;
    const first = Math.min(n, this.cap - tail);
    this.buf.set(bytes.subarray(0, first), tail);
    if (n > first) this.buf.set(bytes.subarray(first, n), 0);
    this.len += n;
    return n;
  }
}

export const pipeOps = {
  read(k, p, f, len) {
    const pipe = f.pipe;
    if (!f.readable) fail(E.EBADF);
    if (len === 0) return new Uint8Array(0);
    if (pipe.len > 0) {
      const d = pipe.readBytes(len);
      pipe.writeQ.wakeAll(k);
      return d;
    }
    if (pipe.writers === 0) return new Uint8Array(0);
    if (f.flags & O.NONBLOCK) fail(E.EAGAIN);
    return k.block([pipe.readQ]);
  },
  write(k, p, f, bytes) {
    const pipe = f.pipe;
    if (!f.writable) fail(E.EBADF);
    if (!p.sysState) p.sysState = { done: 0 };
    const st = p.sysState;
    if (pipe.readers === 0) {
      if (st.done > 0) return st.done;
      k.sendSignal(p, SIG.PIPE);
      fail(E.EPIPE);
    }
    const rest = bytes.subarray(st.done);
    if (rest.length === 0) return st.done;
    // writes of <= PIPE_BUF bytes are atomic
    const space = pipe.cap - pipe.len;
    if (rest.length <= PIPE_BUF && space < rest.length) {
      if (f.flags & O.NONBLOCK) { if (st.done) return st.done; fail(E.EAGAIN); }
      return k.block([pipe.writeQ]);
    }
    const n = pipe.writeBytes(rest);
    st.done += n;
    if (n > 0) pipe.readQ.wakeAll(k);
    if (st.done < bytes.length) {
      if (f.flags & O.NONBLOCK) { if (st.done) return st.done; fail(E.EAGAIN); }
      return k.block([pipe.writeQ]);
    }
    return st.done;
  },
  poll(k, p, f) {
    const pipe = f.pipe;
    let mask = 0;
    if (f.readable) {
      if (pipe.len > 0) mask |= POLL.IN | POLL.RDNORM;
      if (pipe.writers === 0 && f.hadWriter !== false) mask |= POLL.HUP;
    }
    if (f.writable) {
      if (pipe.cap - pipe.len >= PIPE_BUF) mask |= POLL.OUT | POLL.WRNORM;
      if (pipe.readers === 0) mask |= POLL.ERR;
    }
    return { mask, queues: [pipe.readQ, pipe.writeQ] };
  },
  ioctl(k, p, f, req, arg) {
    if ((req >>> 0) === 0x541B) { p.w32(arg, f.pipe.len); return 0; }   // FIONREAD
    if ((req >>> 0) === 0x5421) { if (p.u32(arg)) f.flags |= O.NONBLOCK; else f.flags &= ~O.NONBLOCK; return 0; }
    fail(E.ENOTTY);
  },
  close(k, f) {
    const pipe = f.pipe;
    if (f.readable) pipe.readers--;
    if (f.writable) pipe.writers--;
    pipe.readQ.wakeAll(k);
    pipe.writeQ.wakeAll(k);
  },
};
