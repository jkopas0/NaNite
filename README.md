# NaNite — Tiny Core Linux 17.1, natively in WebAssembly

Tiny Core's command-line system, recompiled to WebAssembly and running in a
browser tab. There is no CPU emulator: Tiny Core's own BusyBox (1.36.1, with
Tiny Core's patches and both of its `.config`s) is compiled to wasm against a
port of musl libc, and a small Linux-compatible kernel written in JavaScript
provides the system calls. Tiny Core 17.1's `rootfs.gz` is the filesystem,
and the real boot path runs: `/init` → BusyBox `init` → `rcS` →
`tc-config` → `getty`/`autologin` → `login` → `ash`.

NaNite is unofficial and not affiliated with the Tiny Core Linux project.

The rootfs is changed only where noted: host name `nanite` (via
`/opt/bootsync.sh`), account `user` instead of `tc`, the login banner
(`rootfs-overlay/etc/motd`), and Tiny Core's unused native i386 libraries are
removed. Override with `TC_HOSTNAME=… TC_USERNAME=… bash scripts/build-all.sh`.

## Publishing (GitHub Pages)

`.github/workflows/pages.yml` builds everything from source on each push to
`master` (fetch → build-all → `npm ci` → a boot smoke test → `stage-site.sh`)
and deploys the result. Enable it once in the repository: **Settings → Pages →
Source: GitHub Actions**. `scripts/stage-site.sh [DIR]` produces the same site
locally (default `_site/`).

## Licensing

NaNite's own code is MIT ([LICENSE](LICENSE)); `busybox/fixups.py` is GPL-2.0.
The published image contains BusyBox (GPL-2.0), musl (MIT), Tiny Core's
scripts (GPL-2.0) and xterm.js (MIT) — see [NOTICE.md](NOTICE.md) and
`licenses/`. Every deployed site carries the GPL corresponding source under
`source/` (BusyBox tarball, Tiny Core's patches and configs, and a snapshot of
this repository), linked from the page footer.

## Layout

| Path | What |
|---|---|
| `musl/arch/wasm32/`, `musl/src/*/wasm32/` | musl 1.2.5 port: syscalls are one import, `env.__syscall` |
| `musl/fixups.py` | glibc-compatible resolver behaviour (offline DNS fails at once) |
| `busybox/fixups.py` | vi regex search on POSIX regex (musl has no GNU `re_search`) |
| `rootfs-overlay/` | files that replace rootfs entries (the NaNite login banner) |
| `licenses/`, `NOTICE.md` | third-party license texts and notices |
| `.github/workflows/pages.yml`, `scripts/stage-site.sh` | build and publish to GitHub Pages |
| `extras/` | C replacements for Tiny Core's non-BusyBox binaries (sudo, udevd/udevadm, blkid, rotdash, …) |
| `scripts/` | `fetch.sh`, `build-all.sh` and the individual build steps (run in WSL/Linux) |
| `web/kernel/` | the JS kernel: processes, scheduler, signals, VFS, tty, procfs/sysfs, TCP/IP stack and sockets |
| `web/net/` | what eth0 plugs into: the browser LAN, a WebSocket relay link, and the LAN's virtual gateway |
| `web/index.html`, `web/worker.js` | xterm.js terminal; the kernel runs in a module Worker |
| `web/training/` | Training mode on a separate `training` machine: an engine that knows no chapter (`engine.js`, `ui.js`, `tiers.js` for the difficulty curve, `host.js` for the worker side), and the chapters as data in `content/` — Part I teaches the basics up to a capture-the-flag, "Tooling up" teaches shell scripting, and "After the breach" investigates the break-in with less help. Quests are judged by results (screen output, cwd, files, service progress); scripts are judged by a test bench (`bench.js`): a `bench` command on the machine runs them on test cases, and a service that alone knows the expected results says pass or fail. To add a chapter, write a module in `content/` and list it in `content/index.js` |
| `web/test/run.mjs` | boots the same kernel in Node, for scripted tests |
| `web/test/training.mjs` | checks the training content (`--static`) and plays every chapter's quests on a headless training machine |
| `web/test/net.mjs` | boots several machines on one Ethernet segment, for network tests |

## How it works

- **One syscall import.** musl's `__syscallN` call `env.__syscall(n, a…f)` with
  the asm-generic 32-bit (time64) syscall numbers; the kernel dispatches on `n`.
- **Blocking, fork, setjmp via Asyncify.** All processes share one JS thread.
  A syscall that must wait unwinds the wasm stack (Binaryen Asyncify) and the
  scheduler runs another process; on wake-up the stack is rewound and the
  syscall retried. `fork()` copies linear memory — including the unwound stack —
  into a new instance of the same module. `setjmp`/`longjmp` snapshot and
  restore the unwound stack, so ash's error handling and job control work
  unchanged.
- **Kernel features used by the CLI:** ramfs/tmpfs rootfs loaded from the cpio,
  mounts, procfs (incl. per-process entries and kernel threads), sysfs bits
  (zram), device nodes (tty/console/null/zero/random/rtc/zram/loop/ram), pipes
  and FIFOs, a tty line discipline (canonical mode, echo, ^C/^Z/^\\, job control,
  termios, window size), sessions and process groups, signals with handlers,
  `wait*`, credentials and permission checks (setuid `busybox.suid`/`sudo`),
  `mmap`, timers, `poll`/`select`.
- **A real IPv4 stack** (`web/kernel/inet.js`, `tcp.js`, `net.js`). Both `lo`
  and the `eth0` NIC move frames: ARP, IPv4 with fragmentation and
  reassembly, ICMP (echo, errors, ping sockets), UDP, TCP, raw IP sockets
  and AF_PACKET sockets. Routing uses a longest-prefix table with connected
  routes, and the usual ioctls, sysctls, `/proc/net/*` and
  `/sys/class/net/*` are there. TCP does window scaling, MSS, RFC 6298
  retransmission, fast retransmit, slow start and congestion avoidance,
  Nagle, zero-window probing, half-close and TIME_WAIT. Tiny Core's own boot
  runs unchanged: `dhcp.sh` starts BusyBox `udhcpc` on `eth0`, which leases
  an address over raw packet sockets and runs `default.script` to configure
  the interface, the default route and `/etc/resolv.conf`.
- **What eth0 is plugged into** (`web/net/`). By default every NaNite tab on
  the same origin joins one Ethernet segment over a `BroadcastChannel`. One
  tab, picked with a Web Lock, also runs the LAN's virtual gateway
  `10.0.2.2`, much like QEMU's user networking. The gateway hands out
  `10.0.2.0/24` leases over DHCP and answers ping. It serves DNS for
  `gateway.lan` and for each machine's DHCP hostname (`<host>.lan`), and it
  answers NTP. It has no uplink, so it reports destinations outside the LAN
  as unreachable, as a router would.
  `?net=wss://…` connects `eth0` to an Ethernet-over-WebSocket relay instead
  (one frame per binary message, as websockproxy-style relays use), which
  can give real internet access; that relay's network then provides DHCP.
  `?net=none` removes the NIC. The page waits up to 5 s for a relay before
  booting, so DHCP at boot finds the relay's network; a URL that cannot work
  (malformed, not `ws(s)://`, or `ws://` from an `https` page) leaves `eth0`
  unplugged and shows why. Pages served over plain `http` from a LAN
  address have no Web Locks, so there the tabs elect the gateway over a
  `BroadcastChannel` instead (the oldest live tab runs it).
- **Save states** (`web/kernel/snapshot.js`). **Save** writes the whole
  running machine to one `.nanite` file; **Load** (or dropping the file on
  the page) brings it back exactly where it was: processes mid-system-call,
  open files, pipes, terminals, TCP connections, the network configuration
  and timers. Snapshots happen between scheduler slices, when every process
  is unwound at a system call, so a process is saved as its wasm linear
  memory plus stack pointer and restored the way `fork()` makes a child. The
  rest of the kernel's object graph goes into gzipped JSON with shared
  objects and buffers kept shared. `/proc` and `/sys` are rebuilt rather
  than saved. Timers keep their deadlines on the kernel's uptime clock, which
  carries on from the snapshot; wall-clock time is the host's. A typical
  snapshot is 2–3 MB. Each file records its container format and a schema
  fingerprint: a hash of the kernel code whose objects it holds. A file
  from another NaNite version, or one that is damaged (gzip CRC, sizes,
  every reference and class checked), is rejected with the reason. The
  file is checked, and the system restored, in a second worker, so the
  running system is replaced only once the load has succeeded.

## Build

In WSL (or any Linux with gcc, make, python3, curl):

```sh
bash scripts/fetch.sh       # toolchain + sources into ~/tcwasm
bash scripts/build-all.sh   # writes web/rootfs.cpio.gz
```

Then serve `web/` over HTTP (it fetches `rootfs.cpio.gz` and uses module workers):

```sh
cd web && npm install && python -m http.server 8642
```

Open <http://localhost:8642>. Boot parameters can be passed as
`?cmdline=...` (e.g. `?cmdline=loglevel=3 superuser`), and the network with
`?net=lan` (default), `?net=<name>` (a separate LAN), `?net=none` or
`?net=wss://relay.example/`. Open two tabs to get two machines on one LAN:
`ping`, `nc`, `wget`, `telnet`, `tftp`, `ntpd` and `udhcpd` work between
them.

Tests in Node: `node web/test/run.mjs --script-file web/test/sweep1.txt`
(add `--net` for an `eth0` with the gateway, `--save FILE` to snapshot the
system when the run ends, `--restore FILE` to start from a snapshot). For two machines:
`node web/test/net.mjs web/test/net-a.txt web/test/net-b.txt`.

## Known differences from a real machine

- **Network: IPv4 only, LAN only by default.** AF_INET6 sockets fail with
  `EAFNOSUPPORT`, as with `ipv6.disable=1`. Without a relay, the LAN has no
  route to the internet, so `tce-load -w` cannot download extensions. Not
  implemented: IP forwarding/netfilter, TCP SACK, timestamps, urgent data
  and keepalive probes (`SO_KEEPALIVE` is accepted), multicast routing, and
  netlink, which BusyBox here does not use. Every tab boots as `nanite`, so
  DNS on the LAN sees the same name from each; set a hostname and restart
  `udhcpc` to tell machines apart.
- **No disks.** Reloading the page is a reboot; `filetool.sh` has no backup
  device. Save states are the way to keep a system, but a snapshot only
  loads into the NaNite version that wrote it (see above). A
  restored `eth0` keeps its MAC address and DHCP lease, so don't run a
  snapshot and its original side by side on the same LAN.
- **Non-BusyBox programs are reimplementations.** `sudo` (1.7.8p1 behaviour,
  real `/etc/sudoers`), udev, `blkid`, e2fsprogs and the rest print what they
  would on a disk-less machine, but are not the original code.
- **Not implemented yet:** AF_UNIX sockets (`syslog` boot code), ptys
  (`script`, `telnetd`), squashfs/loop mounts for extensions.
- **Preemption only at syscalls.** A compiled program that loops forever
  without making any system call cannot be interrupted with ^C (shell loops
  can).
- Synthesized hardware: `/proc/cpuinfo` describes a QEMU i686 CPU, 1 GB RAM.
