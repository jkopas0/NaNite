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
| `web/test/run.mjs` | boots the same kernel in Node, for scripted tests |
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
  `?net=none` removes the NIC.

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
(add `--net` for an `eth0` with the gateway). For two machines:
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
- **No disks or persistence.** Reloading the page is a reboot; `filetool.sh`
  has no backup device.
- **Non-BusyBox programs are reimplementations.** `sudo` (1.7.8p1 behaviour,
  real `/etc/sudoers`), udev, `blkid`, e2fsprogs and the rest print what they
  would on a disk-less machine, but are not the original code.
- **Not implemented yet:** AF_UNIX sockets (`syslog` boot code), ptys
  (`script`, `telnetd`), squashfs/loop mounts for extensions.
- **Preemption only at syscalls.** A compiled program that loops forever
  without making any system call cannot be interrupted with ^C (shell loops
  can).
- Synthesized hardware: `/proc/cpuinfo` describes a QEMU i686 CPU, 1 GB RAM.
