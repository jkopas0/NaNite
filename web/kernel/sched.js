// Wait queues and small shared helpers.

export class WaitQueue {
  constructor() { this.waiters = new Set(); }
  add(p) { this.waiters.add(p); p.waitQueues.push(this); }
  remove(p) { this.waiters.delete(p); }
  wakeAll(kernel) {
    if (this.waiters.size === 0) return;
    for (const p of [...this.waiters]) kernel.wake(p);
  }
}

// Returned by syscall handlers / file ops to ask the kernel to put the
// calling process to sleep and retry the syscall when woken.
export class Block {
  constructor(queues = [], timeoutMs = -1) { this.queues = queues; this.timeoutMs = timeoutMs; }
}

export const enc = new TextEncoder();
export const dec = new TextDecoder();
