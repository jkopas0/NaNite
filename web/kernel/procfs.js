// procfs, sysfs, devpts, memory accounting and fake kernel threads.
import { E, S } from './constants.js';
import { Inode, dynDir, fail, major, minor, makedev, isDir } from './vfs.js';
import { BlockDev } from './files.js';
import { enc, dec } from './sched.js';

const KTHREADS = [
  'kthreadd', 'pool_workqueue_release', 'kworker/R-rcu_gp', 'kworker/R-sync_wq', 'kworker/R-slub_flushwq',
  'kworker/R-netns', 'kworker/0:0-events', 'kworker/0:0H-events_highpri', 'kworker/u4:0-events_unbound',
  'kworker/R-mm_percpu_wq', 'rcu_tasks_kthread', 'rcu_tasks_rude_kthread', 'rcu_tasks_trace_kthread',
  'ksoftirqd/0', 'rcu_preempt', 'rcu_exp_par_gp_kthread_worker/0', 'rcu_exp_gp_kthread_worker',
  'migration/0', 'idle_inject/0', 'cpuhp/0', 'kdevtmpfs', 'kworker/R-inet_frag_wq', 'kauditd',
  'oom_reaper', 'kworker/R-writeback', 'kcompactd0', 'kworker/R-kblockd', 'kworker/R-ata_sff',
  'kworker/R-md', 'kworker/R-md_bitmap', 'kworker/R-rpciod', 'kworker/R-xprtiod', 'kswapd0',
  'kworker/R-nfsiod', 'kworker/R-acpi_thermal_pm', 'scsi_eh_0', 'kworker/R-scsi_tmf_0', 'scsi_eh_1',
  'kworker/R-scsi_tmf_1', 'kworker/0:1-events', 'kworker/u4:1-events_unbound', 'kworker/R-zswap-shrink',
  'kworker/0:2-events',
];

export function installProcfs(K) {
  const P = K.prototype;

  // ---- memory accounting (kB) ------------------------------------------------------
  P.memTotalBytes = function () { return this.memTotalKb * 1024; };
  P.memInfo = function () {
    const total = this.memTotalKb;
    let procKb = 0;
    for (const p of this.procs.values()) if (p.memory) procKb += Math.ceil(Math.min(p.memory.buffer.byteLength, (p.mm ? p.mm.mapped + p.mm.base : 0)) / 1024 / 4);
    let shmem = 0;
    for (const m of this.vfs.mounts) {
      if (['rootfs', 'tmpfs', 'devtmpfs'].includes(m.fs.type)) shmem += Math.ceil(m.fs.used / 4096) * 4;
    }
    const baseUsed = 18000;            // kernel + slab
    const buffers = 1200;
    const cached = shmem + 6000;
    const used = baseUsed + procKb + buffers + cached;
    const free = Math.max(1024, total - used);
    const swapTotal = this.swaps.reduce((s, x) => s + Math.floor(x.size / 1024) - 4, 0);
    return {
      total, free, available: Math.max(0, free + cached - shmem - 2000), buffers, cached, shmem,
      swapTotal, swapFree: swapTotal, procKb, slab: 9000,
    };
  };
  P.loadavg = function () {
    const now = this.uptimeMs();
    if (!this.la) this.la = { t: now, v: [0, 0, 0] };
    const dt = (now - this.la.t) / 1000;
    if (dt >= 1) {
      let n = 0;
      for (const p of this.procs.values()) if (p.state === 'R' && !p.stopped) n++;
      n = Math.max(0, n - 1);
      [60, 300, 900].forEach((T, i) => {
        const e = Math.exp(-dt / T);
        this.la.v[i] = this.la.v[i] * e + n * (1 - e);
      });
      this.la.t = now;
    }
    return this.la.v;
  };

  // ---- small builders ----------------------------------------------------------------
  const gen = (fs, mode, fn, store) => {
    const i = new Inode(fs, S.IFREG | mode);
    i.gen = fn;
    if (store) i.store = store;
    return i;
  };
  const link = (fs, fn) => { const i = new Inode(fs, S.IFLNK | 0o777); i.readlinkFn = fn; return i; };
  const staticDir = (fs, entries, mode = 0o555) => {
    const m = new Map(entries);
    const d = dynDir(fs, mode, () => [...m]);
    for (const [, c] of m) if (isDir(c.mode)) c.parent = d;
    return d;
  };

  P.ttyNr = function (p) {
    const t = p.ctty;
    if (!t) return 0;
    if (t === this.consoleTty && t.index === 0) return (5 << 8) | 1;
    return (4 << 8) | t.index;
  };
  P.kernelThreads = function () {
    if (!this._kthreads) this._kthreads = KTHREADS.map((name, i) => ({ pid: i + 2, comm: name, ppid: i === 0 ? 0 : 2 }));
    return this._kthreads;
  };

  P.procStat = function (p) {
    const ticks = (ms) => Math.floor(ms / 10);
    const start = ticks(p.startTime);
    const vsz = p.memory ? p.memory.buffer.byteLength : 0;
    const rss = p.mm ? Math.ceil((p.mm.base + p.mm.mapped) / 4096 / 3) : 0;
    const tpgid = p.ctty && p.ctty.pgrp ? p.ctty.pgrp : -1;
    const sigs = (pred) => { let m = 0n; p.sigactions.forEach((a, i) => { if (i && pred(a)) m |= 1n << BigInt(i - 1); }); return m; };
    const ign = sigs(a => a.handler === 1), cgt = sigs(a => a.handler > 1);
    const f = [p.pid, `(${p.comm})`, p.stateChar, p.ppid, p.pgid, p.sid, this.ttyNr(p), tpgid, 0x400100,
      0, 0, 0, 0, ticks(p.cpuMs), 0, ticks(p.childCpuMs), 0, 20 + p.nice, p.nice, 1, 0, start, vsz, rss,
      4294967295, 1, 1, 0, 0, 0, Number(p.pending & 0x7fffffffn), Number(p.sigmask & 0x7fffffffn),
      Number(ign & 0x7fffffffn), Number(cgt & 0x7fffffffn), 0, 0, 0, 17, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
      p.state === 'Z' ? ((p.exitInfo?.code || 0) << 8) : 0];
    return f.join(' ') + '\n';
  };
  P.kthreadStat = function (t) {
    return [t.pid, `(${t.comm})`, t.comm.startsWith('kworker/R') ? 'I' : 'S', t.ppid, 0, 0, 0, -1, 0x208040,
      0, 0, 0, 0, 0, 0, 0, 0, t.comm.startsWith('migration') ? -100 : 20, t.comm.includes('H-') ? -20 : 0,
      1, 0, 2, 0, 0, 4294967295, 0, 0, 0, 0, 0, 0, 0, 2147483647, 0, 0, 0, 0, 17, 0, 0, 0, 0, 0, 0, 0, 0, 0,
      0, 0, 0, 0].join(' ') + '\n';
  };
  P.procStatus = function (p) {
    const hex = (b) => (b & 0xffffffffffffffffn).toString(16).padStart(16, '0');
    let ign = 0n, cgt = 0n;
    p.sigactions.forEach((a, i) => { if (!i) return; if (a.handler === 1) ign |= 1n << BigInt(i - 1); else if (a.handler > 1) cgt |= 1n << BigInt(i - 1); });
    const kb = (n) => `${String(Math.ceil(n / 1024)).padStart(8)} kB`;
    const vsz = p.memory ? p.memory.buffer.byteLength : 0;
    const rss = p.mm ? (p.mm.base + p.mm.mapped) / 3 : 0;
    const st = { R: 'R (running)', S: 'S (sleeping)', T: 'T (stopped)', Z: 'Z (zombie)' }[p.stateChar];
    const lines = [
      `Name:\t${p.comm}`, `Umask:\t${p.umask.toString(8).padStart(4, '0')}`, `State:\t${st}`,
      `Tgid:\t${p.pid}`, `Ngid:\t0`, `Pid:\t${p.pid}`, `PPid:\t${p.ppid}`, `TracerPid:\t0`,
      `Uid:\t${p.uid}\t${p.euid}\t${p.suid}\t${p.fsuid}`, `Gid:\t${p.gid}\t${p.egid}\t${p.sgid}\t${p.fsgid}`,
      `FDSize:\t${p.fds.size > 64 ? 256 : 64}`, `Groups:\t${p.groups.join(' ')}${p.groups.length ? ' ' : ''}`,
      `NStgid:\t${p.pid}`, `NSpid:\t${p.pid}`, `NSpgid:\t${p.pgid}`, `NSsid:\t${p.sid}`, `Kthread:\t0`,
    ];
    if (p.state !== 'Z') lines.push(
      `VmPeak:\t${kb(vsz)}`, `VmSize:\t${kb(vsz)}`, `VmLck:\t${kb(0)}`, `VmPin:\t${kb(0)}`,
      `VmHWM:\t${kb(rss)}`, `VmRSS:\t${kb(rss)}`, `RssAnon:\t${kb(rss * 0.4)}`, `RssFile:\t${kb(rss * 0.6)}`,
      `RssShmem:\t${kb(0)}`, `VmData:\t${kb(p.mm ? p.mm.mapped : 0)}`, `VmStk:\t${kb(132 * 1024)}`,
      `VmExe:\t${kb(p.exe ? p.exe.size : 0)}`, `VmLib:\t${kb(0)}`, `VmPTE:\t${kb(16 * 1024)}`, `VmSwap:\t${kb(0)}`);
    lines.push(`Threads:\t1`, `SigQ:\t0/3812`, `SigPnd:\t${hex(0n)}`, `ShdPnd:\t${hex(p.pending)}`,
      `SigBlk:\t${hex(p.sigmask)}`, `SigIgn:\t${hex(ign)}`, `SigCgt:\t${hex(cgt)}`,
      `CapInh:\t0000000000000000`, `CapPrm:\t${p.euid === 0 ? '000001ffffffffff' : '0000000000000000'}`,
      `CapEff:\t${p.euid === 0 ? '000001ffffffffff' : '0000000000000000'}`, `CapBnd:\t000001ffffffffff`,
      `CapAmb:\t0000000000000000`, `NoNewPrivs:\t0`, `Speculation_Store_Bypass:\tvulnerable`,
      `Cpus_allowed:\t1`, `Cpus_allowed_list:\t0`, `voluntary_ctxt_switches:\t${Math.floor(p.cpuMs) + 1}`,
      `nonvoluntary_ctxt_switches:\t0`);
    return lines.join('\n') + '\n';
  };

  P.mountsText = function (p) {
    const lines = [];
    for (const m of this.vfs.mounts) {
      let mp = '/';
      if (m.mountpoint) {
        // path of the mountpoint
        mp = this.vfs.pathOf({ root: this.vfs.rootMount.root }, m.mountpoint);
      }
      const esc = (s) => s.replace(/ /g, '\\040').replace(/\t/g, '\\011');
      lines.push(`${esc(m.source)} ${esc(mp)} ${m.fstype} ${m.opts} 0 0`);
    }
    return lines.join('\n') + '\n';
  };

  // ---- /proc ----------------------------------------------------------------------------
  // `into`: an existing FileSystem object to build into (snapshot restore)
  P.makeProcFs = function (into) {
    const k = this;
    const fs = into ? Object.assign(into, this.vfs.newFs('proc', { magic: 0x9fa0 })) : this.vfs.newFs('proc', { magic: 0x9fa0 });
    fs.synthetic = 'proc';      // rebuilt, not saved, by snapshots
    const pidDirs = new Map();
    const T = (s) => () => s;

    const pidDir = (pid) => {
      const p = k.procs.get(pid);
      const kt = !p && k.kernelThreads().find(t => t.pid === pid);
      if (!p && !kt) { pidDirs.delete(pid); return null; }
      let d = pidDirs.get(pid);
      // /proc/<pid> and everything in it belongs to the process's euid/egid
      const own = (dir) => {
        if (!p) return;
        dir.uid = p.euid; dir.gid = p.egid;
        for (const [, c] of dir.dyn.list ? (dir.ownList || []) : []) { c.uid = p.euid; c.gid = p.egid; }
      };
      if (d && d.owner === (p || kt)) { own(d); return d; }
      const owner = p || kt;
      const entries = [];
      if (p) {
        const alive = () => k.procs.get(pid) === p;
        const pp = () => { if (!alive()) fail(E.ESRCH); return p; };
        const fdDir = dynDir(fs, 0o500, () => {
          const q = pp();
          return [...q.fds.keys()].sort((a, b) => a - b).map(fd => [String(fd), fdLink(q, fd)]);
        });
        const fdLinks = new Map();
        const fdLink = (q, fd) => {
          const key = fd;
          let l = fdLinks.get(key);
          if (!l) { l = link(fs, () => { const e = q.fds.get(fd); if (!e) fail(E.ENOENT); return e.file.path; }); l.mode = S.IFLNK | 0o700; fdLinks.set(key, l); }
          l.uid = q.euid; l.gid = q.egid;
          return l;
        };
        fdDir.dyn.lookup = (name) => { const q = pp(); const fd = +name; return q.fds.has(fd) ? fdLink(q, fd) : null; };
        entries.push(
          ['fd', fdDir],
          ['cmdline', gen(fs, 0o444, () => { const q = pp(); return q.state === 'Z' ? '' : q.argv.join('\0') + (q.argv.length ? '\0' : ''); })],
          ['comm', gen(fs, 0o644, () => pp().comm + '\n', (q, b) => { pp().comm = dec.decode(b).replace(/\n$/, '').slice(0, 15); })],
          ['stat', gen(fs, 0o444, () => k.procStat(pp()))],
          ['status', gen(fs, 0o444, () => k.procStatus(pp()))],
          ['statm', gen(fs, 0o444, () => { const q = pp(); const v = q.memory ? q.memory.buffer.byteLength / 4096 : 0; return `${v} ${Math.ceil(v / 3)} ${Math.ceil(v / 6)} 1 0 ${Math.ceil(v / 2)} 0\n`; })],
          ['environ', gen(fs, 0o400, () => { const q = pp(); return q.envp.join('\0') + (q.envp.length ? '\0' : ''); })],
          ['exe', link(fs, () => { const q = pp(); if (!q.exePath) fail(E.ENOENT); return q.exePath; })],
          ['cwd', link(fs, () => k.vfs.pathOf(pp(), pp().cwd) ?? '/')],
          ['root', link(fs, () => '/')],
          ['mounts', gen(fs, 0o444, () => k.mountsText(pp()))],
          ['maps', gen(fs, 0o444, () => { const q = pp(); const sz = q.memory ? q.memory.buffer.byteLength : 0; return `00000000-${sz.toString(16).padStart(8, '0')} rw-p 00000000 00:00 0          [heap]\n`; })],
          ['oom_score_adj', gen(fs, 0o644, () => (p.oomAdj || 0) + '\n', (q, b) => { p.oomAdj = parseInt(dec.decode(b), 10) || 0; })],
          ['oom_adj', gen(fs, 0o644, () => '0\n', () => {})],
          ['oom_score', gen(fs, 0o444, () => '0\n')],
          ['wchan', gen(fs, 0o444, () => (p.state === 'S' ? 'do_select' : '0'))],
          ['limits', gen(fs, 0o444, () => 'Limit                     Soft Limit           Hard Limit           Units     \n')],
          ['io', gen(fs, 0o400, () => 'rchar: 0\nwchar: 0\nsyscr: 0\nsyscw: 0\nread_bytes: 0\nwrite_bytes: 0\ncancelled_write_bytes: 0\n')],
        );
      } else {
        entries.push(
          ['cmdline', gen(fs, 0o444, T(''))],
          ['comm', gen(fs, 0o644, T(kt.comm + '\n'))],
          ['stat', gen(fs, 0o444, () => k.kthreadStat(kt))],
          ['status', gen(fs, 0o444, () => `Name:\t${kt.comm}\nUmask:\t0000\nState:\tS (sleeping)\nTgid:\t${kt.pid}\nNgid:\t0\nPid:\t${kt.pid}\nPPid:\t${kt.ppid}\nTracerPid:\t0\nUid:\t0\t0\t0\t0\nGid:\t0\t0\t0\t0\nFDSize:\t64\nGroups:\t\nKthread:\t1\nThreads:\t1\n`)],
          ['exe', link(fs, () => fail(E.ENOENT))],
          ['fd', dynDir(fs, 0o500, () => [])],
        );
      }
      d = staticDir(fs, entries);
      d.parent = fs.root;
      d.name = String(pid);
      d.owner = owner;
      d.ownList = entries;
      own(d);
      pidDirs.set(pid, d);
      return d;
    };

    const kv = (o) => Object.entries(o).map(([a, b]) => `${a}:${' '.repeat(Math.max(1, 16 - a.length))}${String(b).padStart(8)} kB`).join('\n') + '\n';
    const meminfo = () => {
      const m = k.memInfo();
      const hi = Math.max(0, m.total - 890000);
      return kv({
        MemTotal: m.total, MemFree: m.free, MemAvailable: m.available, Buffers: m.buffers, Cached: m.cached,
        SwapCached: 0, Active: Math.floor(m.cached * 0.4 + m.procKb * 0.5), Inactive: Math.floor(m.cached * 0.6 + m.procKb * 0.5),
        'Active(anon)': Math.floor(m.procKb * 0.5 + m.shmem * 0.5), 'Inactive(anon)': Math.floor(m.procKb * 0.5 + m.shmem * 0.5),
        'Active(file)': Math.floor((m.cached - m.shmem) * 0.4), 'Inactive(file)': Math.floor((m.cached - m.shmem) * 0.6),
        Unevictable: 0, Mlocked: 0, HighTotal: hi, HighFree: Math.max(0, Math.min(hi, m.free - 800000)),
        LowTotal: m.total - hi, LowFree: Math.min(m.free, m.total - hi), SwapTotal: m.swapTotal, SwapFree: m.swapFree,
        Zswap: 0, Zswapped: 0, Dirty: 0, Writeback: 0, AnonPages: m.procKb, Mapped: Math.floor(m.procKb / 2),
        Shmem: m.shmem, KReclaimable: 1800, Slab: m.slab, SReclaimable: 1800, SUnreclaim: m.slab - 1800,
        KernelStack: 520, PageTables: 400, SecPageTables: 0, NFS_Unstable: 0, Bounce: 0, WritebackTmp: 0,
        CommitLimit: Math.floor(m.total / 2 + m.swapTotal), Committed_AS: m.procKb * 2 + 8000,
        VmallocTotal: 122880, VmallocUsed: 2400, VmallocChunk: 0, Percpu: 120,
        HardwareCorrupted: 0, AnonHugePages: 0, ShmemHugePages: 0, ShmemPmdMapped: 0,
        FileHugePages: 0, FilePmdMapped: 0, Unaccepted: 0, Balloon: 0,
      }) + `HugePages_Total:       0\nHugePages_Free:        0\nHugePages_Rsvd:        0\nHugePages_Surp:        0\nHugepagesize:       4096 kB\nHugetlb:               0 kB\nDirectMap4k:       12280 kB\nDirectMap4M:      901120 kB\n`;
    };
    const cpuinfo = () => `processor\t: 0\nvendor_id\t: GenuineIntel\ncpu family\t: 6\nmodel\t\t: 6\nmodel name\t: QEMU Virtual CPU version 2.5+\nstepping\t: 3\nmicrocode\t: 0x1\ncpu MHz\t\t: 2399.998\ncache size\t: 16384 KB\nphysical id\t: 0\nsiblings\t: 1\ncore id\t\t: 0\ncpu cores\t: 1\napicid\t\t: 0\ninitial apicid\t: 0\nfdiv_bug\t: no\nf00f_bug\t: no\ncoma_bug\t: no\nfpu\t\t: yes\nfpu_exception\t: yes\ncpuid level\t: 13\nwp\t\t: yes\nflags\t\t: fpu de pse tsc msr pae mce cx8 apic sep mtrr pge mca cmov pat pse36 clflush mmx fxsr sse sse2 ht constant_tsc nopl xtopology cpuid tsc_known_freq pni ssse3 cx16 sse4_1 sse4_2 x2apic popcnt aes xsave rdrand hypervisor lahf_lm cpuid_fault pti\nbugs\t\t: cpu_meltdown spectre_v1 spectre_v2 spec_store_bypass l1tf mds swapgs itlb_multihit mmio_unknown bhi its\nbogomips\t: 4799.99\nclflush size\t: 64\ncache_alignment\t: 64\naddress sizes\t: 40 bits physical, 48 bits virtual\npower management:\n\n`;
    const statFile = () => {
      const up = Math.floor(k.uptimeMs() / 10);
      let busy = 0;
      for (const p of k.procs.values()) busy += Math.floor((p.cpuMs + p.childCpuMs) / 10);
      busy = Math.min(busy, up);
      const idle = up - busy;
      const cpu = `${Math.floor(busy * 0.7)} 0 ${Math.floor(busy * 0.3)} ${idle} 12 0 3 0 0 0`;
      const running = [...k.procs.values()].filter(p => p.state === 'R' && !p.stopped).length || 1;
      return `cpu  ${cpu}\ncpu0 ${cpu}\nintr ${up * 3} 0\nctxt ${up * 5}\nbtime ${Math.floor((k.realtimeMs() - k.uptimeMs()) / 1000)}\nprocesses ${k.nextPid}\nprocs_running ${running}\nprocs_blocked 0\nsoftirq ${up} 0 0 0 0 0 0 0 0 0 0\n`;
    };
    const swaps = () => 'Filename\t\t\t\tType\t\tSize\t\tUsed\t\tPriority\n' +
      k.swaps.map(s => `${s.path.padEnd(40)}${s.type.padEnd(16)}${String(Math.floor(s.size / 1024) - 4).padEnd(16)}0\t\t${s.prio}`).join('\n') + (k.swaps.length ? '\n' : '');
    const partitions = () => {
      let s = 'major minor  #blocks  name\n\n';
      for (const [rdev, d] of k.blockDevs) if (d.partition && d.size > 0) s += `${String(major(rdev)).padStart(4)} ${String(minor(rdev)).padStart(7)} ${String(Math.floor(d.size / 1024)).padStart(10)} ${d.name}\n`;
      return s;
    };
    const sysctl = (val, store) => gen(fs, store ? 0o644 : 0o444, typeof val === 'function' ? val : T(val + '\n'), store);
    const rootWrite = (fn) => (p, b) => { if (p.euid !== 0) fail(E.EACCES); fn(dec.decode(b).replace(/\n$/, '')); };
    const netInt = (n) => sysctl(() => k.netSysctl[n] + '\n', rootWrite(v => { const x = parseInt(v, 10); if (!Number.isFinite(x)) fail(E.EINVAL); k.netSysctl[n] = x; }));
    const netVec = (n) => sysctl(() => k.netSysctl[n].join('\t') + '\n', rootWrite(v => {
      const x = v.trim().split(/\s+/).map(t => parseInt(t, 10));
      if (x.length !== 2 || x.some(t => !Number.isFinite(t))) fail(E.EINVAL);
      if (n === 'ip_local_port_range' && (x[0] < 1 || x[1] > 65535 || x[0] > x[1])) fail(E.EINVAL);
      k.netSysctl[n] = x;
    }));
    const sys = staticDir(fs, [
      ['kernel', staticDir(fs, [
        ['hostname', sysctl(() => k.hostname + '\n', rootWrite(v => { k.hostname = v.slice(0, 64); }))],
        ['domainname', sysctl(() => k.domainname + '\n', rootWrite(v => { k.domainname = v.slice(0, 64); }))],
        ['osrelease', sysctl(k.uts.release)], ['ostype', sysctl('Linux')], ['version', sysctl(k.uts.version)],
        ['pid_max', sysctl('32768')], ['threads-max', sysctl('7624')], ['printk', sysctl('3\t4\t1\t7', () => {})],
        ['dmesg_restrict', sysctl('0', () => {})], ['panic', sysctl('0', () => {})], ['ngroups_max', sysctl('65536')],
        ['random', staticDir(fs, [
          ['boot_id', sysctl(k.bootId)], ['uuid', gen(fs, 0o444, () => crypto.randomUUID() + '\n')],
          ['entropy_avail', sysctl('256')], ['poolsize', sysctl('256')],
        ])],
      ])],
      ['vm', staticDir(fs, [
        ['drop_caches', sysctl('0', rootWrite(() => {}))], ['swappiness', sysctl('60', rootWrite(() => {}))],
        ['overcommit_memory', sysctl('0', rootWrite(() => {}))], ['min_free_kbytes', sysctl('3846', rootWrite(() => {}))],
      ])],
      ['fs', staticDir(fs, [
        ['file-nr', gen(fs, 0o444, () => `${[...k.procs.values()].reduce((s, p) => s + p.fds.size, 0) * 4} 0 101052\n`)],
        ['file-max', sysctl('101052')],
      ])],
      ['net', staticDir(fs, [
        ['ipv4', staticDir(fs, [
          ...['ip_forward', 'ip_default_ttl', 'icmp_echo_ignore_all', 'icmp_echo_ignore_broadcasts', 'tcp_syn_retries',
            'tcp_synack_retries', 'tcp_retries2', 'tcp_fin_timeout', 'tcp_keepalive_time', 'tcp_keepalive_intvl',
            'tcp_keepalive_probes'].map(n => [n, netInt(n)]),
          ['ip_local_port_range', netVec('ip_local_port_range')], ['ping_group_range', netVec('ping_group_range')],
          ['tcp_rmem', sysctl(() => k.netSysctl.tcp_rmem.join('\t') + '\n')], ['tcp_wmem', sysctl(() => k.netSysctl.tcp_wmem.join('\t') + '\n')],
          ['tcp_congestion_control', sysctl('reno')], ['tcp_window_scaling', sysctl('1')], ['tcp_sack', sysctl('0')], ['tcp_timestamps', sysctl('0')],
        ])],
        ['core', staticDir(fs, [['somaxconn', netInt('somaxconn')], ['rmem_default', sysctl('212992')], ['wmem_default', sysctl('212992')], ['rmem_max', sysctl('212992')], ['wmem_max', sysctl('212992')]])],
      ])],
    ]);
    const net = staticDir(fs, [
      ['dev', gen(fs, 0o444, () => k.netDevText())],
      ['route', gen(fs, 0o444, () => k.netRouteText())],
      ['arp', gen(fs, 0o444, () => k.netArpText())],
      ['tcp', gen(fs, 0o444, () => k.netTcpText())],
      ['udp', gen(fs, 0o444, () => k.netUdpText())],
      ['raw', gen(fs, 0o444, () => k.netUdpText(true))],
      ['packet', gen(fs, 0o444, () => k.netPacketText())],
      ['snmp', gen(fs, 0o444, () => k.netSnmpText())],
      ['tcp6', gen(fs, 0o444, T('  sl  local_address                         remote_address                        st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n'))],
      ['udp6', gen(fs, 0o444, T('  sl  local_address                         remote_address                        st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode ref pointer drops\n'))],
      ['raw6', gen(fs, 0o444, T('  sl  local_address                         remote_address                        st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode ref pointer drops\n'))],
      ['unix', gen(fs, 0o444, () => k.netUnixText ? k.netUnixText() : 'Num       RefCount Protocol Flags    Type St Inode Path\n')],
    ]);
    const statics = new Map([
      ['fb', gen(fs, 0o444, T(''))],
      ['fs', staticDir(fs, [])],
      ['bus', staticDir(fs, [])],
      ['irq', staticDir(fs, [])],
      ['sys', sys],
      ['tty', staticDir(fs, [['drivers', gen(fs, 0o444, T('/dev/tty             /dev/tty        5       0 system:/dev/tty\n/dev/console         /dev/console    5       1 system:console\n/dev/ptmx            /dev/ptmx       5       2 system\n/dev/vc/0            /dev/vc/0       4       0 system:vtmaster\nserial               /dev/ttyS       4 64-67 serial\npty_slave            /dev/pts      136 0-1048575 pty:slave\npty_master           /dev/ptm      128 0-1048575 pty:master\nunknown              /dev/tty        4 1-63 console\n'))]])],
      ['driver', staticDir(fs, [])],
      ['self', link(fs, (p) => String(p.pid))],
      ['thread-self', link(fs, (p) => `${p.pid}/task/${p.pid}`)],
      ['net', net],
      ['cmdline', gen(fs, 0o444, () => k.cmdline + '\n')],
      ['consoles', gen(fs, 0o444, T('tty0                 -WU (EC p  )    4:1\n'))],
      ['cpuinfo', gen(fs, 0o444, cpuinfo)],
      ['crypto', gen(fs, 0o444, T(''))],
      ['devices', gen(fs, 0o444, T('Character devices:\n  1 mem\n  4 /dev/vc/0\n  4 tty\n  4 ttyS\n  5 /dev/tty\n  5 /dev/console\n  5 /dev/ptmx\n  7 vcs\n 10 misc\n 13 input\n 29 fb\n128 ptm\n136 pts\n180 usb\n189 usb_device\n253 rtc\n254 gpiochip\n\nBlock devices:\n  1 ramdisk\n  7 loop\n  8 sd\n 11 sr\n 65 sd\n252 zram\n259 blkext\n'))],
      ['diskstats', gen(fs, 0o444, T(''))],
      ['execdomains', gen(fs, 0o444, T('0-0\tLinux           \t[kernel]\n'))],
      ['filesystems', gen(fs, 0o444, T('nodev\tsysfs\nnodev\ttmpfs\nnodev\tbdev\nnodev\tproc\nnodev\tcgroup\nnodev\tcgroup2\nnodev\tdevtmpfs\nnodev\tdebugfs\nnodev\tsecurityfs\nnodev\tsockfs\nnodev\tpipefs\nnodev\tramfs\nnodev\thugetlbfs\nnodev\tdevpts\n\text3\n\text2\n\text4\n\tsquashfs\n\tvfat\n\tiso9660\nnodev\tnfs\nnodev\tnfs4\nnodev\tautofs\n\tfuseblk\nnodev\tfuse\nnodev\tfusectl\nnodev\tmqueue\nnodev\tbpf\n'))],
      ['interrupts', gen(fs, 0o444, () => `           CPU0       \n  0:         ${String(Math.floor(k.uptimeMs() / 4)).padStart(4)}   IO-APIC   2-edge      timer\n  1:          9   IO-APIC   1-edge      i8042\n  8:          0   IO-APIC   8-edge      rtc0\n  9:          0   IO-APIC   9-fasteoi   acpi\n 12:         15   IO-APIC  12-edge      i8042\n 14:          0   IO-APIC  14-edge      ata_piix\n 15:         54   IO-APIC  15-edge      ata_piix\nNMI:          0   Non-maskable interrupts\nLOC:      ${String(Math.floor(k.uptimeMs())).padStart(5)}   Local timer interrupts\nERR:          0\nMIS:          0\n`)],
      ['iomem', gen(fs, 0o400, T(''))],
      ['ioports', gen(fs, 0o400, T(''))],
      ['kmsg', (() => { const i = new Inode(fs, S.IFREG | 0o400); i.chrOps = null; i.gen = () => k.klogText(); return i; })()],
      ['kallsyms', gen(fs, 0o444, T(''))],
      ['loadavg', gen(fs, 0o444, () => { const l = k.loadavg(); const all = k.procs.size + k.kernelThreads().length; const run = [...k.procs.values()].filter(p => p.state === 'R' && !p.stopped).length || 1; return `${l.map(x => x.toFixed(2)).join(' ')} ${run}/${all} ${k.nextPid - 1}\n`; })],
      ['locks', gen(fs, 0o444, T(''))],
      ['meminfo', gen(fs, 0o444, meminfo)],
      ['misc', gen(fs, 0o444, T('183 hw_random\n237 loop-control\n 58 network_throughput\n 59 network_latency\n 60 cpu_dma_latency\n  1 psaux\n200 tun\n229 fuse\n'))],
      ['modules', gen(fs, 0o444, T(''))],
      ['mounts', link(fs, () => 'self/mounts')],
      ['mtrr', gen(fs, 0o644, T(''))],
      ['pagetypeinfo', gen(fs, 0o400, T(''))],
      ['partitions', gen(fs, 0o444, partitions)],
      ['slabinfo', gen(fs, 0o400, T(''))],
      ['softirqs', gen(fs, 0o444, T(''))],
      ['stat', gen(fs, 0o444, statFile)],
      ['swaps', gen(fs, 0o444, swaps)],
      ['sysrq-trigger', gen(fs, 0o200, T(''), () => {})],
      ['uptime', gen(fs, 0o444, () => { const u = k.uptimeMs() / 1000; let busy = 0; for (const p of k.procs.values()) busy += p.cpuMs / 1000; return `${u.toFixed(2)} ${Math.max(0, u - busy).toFixed(2)}\n`; })],
      ['version', gen(fs, 0o444, () => `Linux version ${k.uts.release} (${k.uts.builder}) (${k.uts.compiler}) ${k.uts.version}\n`)],
      ['vmallocinfo', gen(fs, 0o400, T(''))],
      ['vmstat', gen(fs, 0o444, () => { const m = k.memInfo(); return `nr_free_pages ${Math.floor(m.free / 4)}\nnr_zone_inactive_anon 0\nnr_zone_active_anon 0\npgpgin 0\npgpgout 0\npswpin 0\npswpout 0\n`; })],
      ['zoneinfo', gen(fs, 0o400, T(''))],
    ]);
    for (const [, c] of statics) if (isDir(c.mode)) c.parent = null;
    const root = dynDir(fs, 0o555,
      () => {
        const out = [...statics];
        const pids = [...k.procs.keys(), ...k.kernelThreads().map(t => t.pid)].sort((a, b) => a - b);
        for (const pid of pids) { const d = pidDir(pid); if (d) out.push([String(pid), d]); }
        return out;
      },
      (name) => {
        if (statics.has(name)) return statics.get(name);
        if (/^\d+$/.test(name)) return pidDir(+name);
        return null;
      });
    for (const [, c] of statics) if (isDir(c.mode)) c.parent = root;
    root.parent = root;
    fs.root = root;
    const origPid = pidDir;
    return fs;
  };

  // ---- /sys ---------------------------------------------------------------------------------
  P.makeSysFs = function (into) {
    const k = this;
    const fs = into ? Object.assign(into, this.vfs.newFs('sysfs', { magic: 0x62656572 })) : this.vfs.newFs('sysfs', { magic: 0x62656572 });
    fs.synthetic = 'sysfs';
    const v = this.vfs;
    const root = new Inode(fs, S.IFDIR | 0o555);
    root.parent = root;
    fs.root = root;
    const mk = (path, mode = 0o755) => { const d = v.mkdirP(root, path, mode); return d; };
    const attr = (path, fn, store, mode) => {
      const parts = path.split('/');
      const name = parts.pop();
      const dir = mk(parts.join('/'));
      const i = new Inode(fs, S.IFREG | (mode ?? (store ? 0o644 : 0o444)));
      i.gen = typeof fn === 'function' ? fn : () => fn + '\n';
      if (store) i.store = store;
      i.genSize = 4096;
      dir.entries.set(name, i);
    };
    for (const d of ['block', 'bus', 'class', 'dev', 'devices', 'firmware', 'fs', 'kernel', 'module', 'power']) mk(d);
    // zram0: disksize must be written before mkswap
    const zram = k.zram;
    attr('block/zram0/disksize', () => String(zram.size), (p, b) => {
      if (p.euid !== 0) fail(E.EACCES);
      const s = dec.decode(b).trim();
      const m = /^(\d+)([KMGkmg]?)$/.exec(s);
      if (!m) fail(E.EINVAL);
      zram.size = +m[1] * ({ k: 1024, m: 1048576, g: 1073741824 }[m[2].toLowerCase()] || 1);
      zram.partition = true;
    });
    attr('block/zram0/size', () => String(Math.floor(zram.size / 512)));
    attr('block/zram0/dev', '252:0');
    attr('block/zram0/comp_algorithm', 'lzo lzo-rle [lz4] zstd', () => {});
    attr('block/zram0/reset', '', () => { zram.size = 0; zram.chunks.clear(); }, 0o200);
    attr('block/zram0/max_comp_streams', '1', () => {});
    attr('block/zram0/mm_stat', () => `0 0 0 0 0 0 0 0 0`);
    for (const d of k.ifaces) {
      const b = `class/net/${d.name}/`;
      const hex = (m) => Array.from(m, x => x.toString(16).padStart(2, '0')).join(':');
      attr(b + 'address', () => hex(d.mac) + '\n');
      attr(b + 'broadcast', () => (d.loopback ? '00:00:00:00:00:00' : 'ff:ff:ff:ff:ff:ff') + '\n');
      attr(b + 'addr_len', '6');
      attr(b + 'mtu', () => d.mtu + '\n');
      attr(b + 'tx_queue_len', () => d.txq + '\n');
      attr(b + 'operstate', () => (d.loopback ? 'unknown' : d.up && d.carrier ? 'up' : 'down') + '\n');
      attr(b + 'carrier', () => { if (!d.up) fail(E.EINVAL); return (d.carrier ? 1 : 0) + '\n'; });
      attr(b + 'type', String(d.type));
      attr(b + 'ifindex', () => d.index + '\n');
      attr(b + 'iflink', () => d.index + '\n');
      attr(b + 'flags', () => '0x' + d.flags.toString(16) + '\n');
      attr(b + 'uevent', () => `INTERFACE=${d.name}\nIFINDEX=${d.index}\n`);
      for (const [f, key] of [['rx_bytes', 'rxB'], ['rx_packets', 'rxP'], ['rx_errors', 'rxErr'], ['rx_dropped', 'rxDrop'], ['multicast', 'rxMcast'],
        ['tx_bytes', 'txB'], ['tx_packets', 'txP'], ['tx_errors', 'txErr'], ['tx_dropped', 'txDrop'], ['tx_carrier_errors', 'txCarrier']]) {
        attr(b + 'statistics/' + f, () => d.stats[key] + '\n');
      }
    }
    attr('class/rtc/rtc0/name', 'rtc_cmos rtc_cmos');
    attr('class/rtc/rtc0/dev', '253:0');
    attr('class/tty/tty1/dev', '4:1');
    attr('class/tty/console/dev', '5:1');
    attr('devices/system/cpu/online', '0');
    attr('devices/system/cpu/possible', '0');
    attr('devices/system/cpu/present', '0');
    attr('devices/system/cpu/kernel_max', '7');
    attr('kernel/uevent_helper', '', () => {});
    attr('kernel/hotplug', '', () => {});
    attr('power/state', 'freeze mem disk');
    attr('module/zram/parameters/num_devices', '1');
    return fs;
  };

  P.makeDevPts = function () {
    const fs = this.vfs.newFs('devpts', { magic: 0x1cd1 });
    const root = new Inode(fs, S.IFDIR | 0o755);
    root.parent = root;
    fs.root = root;
    const ptmx = this.vfs.create(root, 'ptmx', S.IFCHR | 0o000, 0, 0, makedev(5, 2));
    ptmx.nlink = 1;
    return fs;
  };
}
