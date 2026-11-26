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
| `web/kernel/` | the JS kernel: processes, scheduler, signals, VFS, tty, procfs/sysfs, sockets |
| `web/index.html`, `web/worker.js` | xterm.js terminal; the kernel runs in a module Worker |
| `web/test/run.mjs` | boots the same kernel in Node, for scripted tests |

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
  `mmap`, timers, `poll`/`select`, a loopback interface (ifconfig/route, ping).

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
`?cmdline=...` (e.g. `?cmdline=loglevel=3 superuser`).

Tests in Node: `node web/test/run.mjs --script-file web/test/sweep1.txt`.

## Known differences from a real machine

- **No network card.** Only `lo` exists; DNS and outside addresses fail as they
  do on an offline Tiny Core, so `tce-load -w` cannot download extensions.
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
