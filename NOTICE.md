# Third-party software

NaNite is an unofficial project. It is not affiliated with or endorsed by the
Tiny Core Linux project. "Tiny Core Linux" and its logo belong to their
respective owners; they appear here because NaNite runs Tiny Core's own,
unmodified boot scripts and configuration.

The published site (`rootfs.cpio.gz` and the files next to it) contains:

| Component | Version | License | Where it comes from |
|---|---|---|---|
| BusyBox | 1.36.1 + Tiny Core's patches and configs | GPL-2.0-only — [licenses/BusyBox-LICENSE.txt](licenses/BusyBox-LICENSE.txt) | busybox.net; Tiny Core's build files from tinycorelinux.net/15.x/x86/release/src/busybox |
| musl libc | 1.2.5, with the wasm32 port in `musl/` | MIT — [licenses/musl-COPYRIGHT.txt](licenses/musl-COPYRIGHT.txt) | musl.libc.org |
| Tiny Core Linux 17.1 rootfs (scripts, configuration, data) | 17.1 | GPL-2.0 (Tiny Core's scripts); the files are their own source | tinycorelinux.net/17.x/x86/release/distribution_files/rootfs.gz |
| xterm.js, @xterm/addon-fit | 6.x / 0.11 | MIT — [licenses/xterm.js-LICENSE.txt](licenses/xterm.js-LICENSE.txt), [licenses/xterm-addon-fit-LICENSE.txt](licenses/xterm-addon-fit-LICENSE.txt) | npm |
| compiler-rt builtins (linked into every .wasm) | LLVM 23 (wasi-sdk 34) | Apache-2.0 WITH LLVM-exception (no notice required for compiled code) | github.com/WebAssembly/wasi-sdk |

Tiny Core's native i386 programs and shared libraries are **not**
redistributed: the build removes the shared libraries (`--strip-native-libs`)
and replaces the programs with the wasm builds and the reimplementations in
`extras/`.

## Corresponding source for the GPL components

Every published build includes, under `source/` on the site:

- `busybox-1.36.1.tar.bz2` — the exact upstream BusyBox source,
- Tiny Core's four BusyBox patches and both `.config` files,
- `nanite-src.tar.gz` — this repository at the commit that was built, which
  contains `busybox/fixups.py` (the further changes made to BusyBox) and the
  scripts used to configure and compile it (`scripts/`).

To rebuild: `bash scripts/fetch.sh && bash scripts/build-all.sh` (see README.md).
