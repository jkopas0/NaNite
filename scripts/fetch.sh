#!/bin/bash
# Download everything the build needs into $TCW (default ~/tcwasm):
# wasi-sdk (clang/wasm-ld), Binaryen (wasm-opt), musl, Tiny Core 17.1's
# rootfs.gz and Tiny Core's BusyBox 1.36.1 sources, configs and patches.
set -euo pipefail
source "$(dirname "$0")/env.sh"
mkdir -p "$TCW/dl" "$TCW/tools"
cd "$TCW/dl"
get() { [ -f "$(basename "$1")" ] || curl -fsSLO "$1"; }
get https://github.com/WebAssembly/wasi-sdk/releases/download/wasi-sdk-34/wasi-sdk-34.0-x86_64-linux.tar.gz
get https://github.com/WebAssembly/binaryen/releases/download/version_133/binaryen-version_133-x86_64-linux.tar.gz
get https://musl.libc.org/releases/musl-1.2.5.tar.gz
get http://tinycorelinux.net/17.x/x86/release/distribution_files/rootfs.gz
BB=http://tinycorelinux.net/15.x/x86/release/src/busybox
for f in busybox-1.36.1.tar.bz2 busybox-1.36.1_config_nosuid busybox-1.36.1_config_suid \
	busybox-1.27.1-wget-make-default-timeout-configurable.patch busybox-1.29.3_root_path.patch \
	busybox-1.33.0_modprobe.patch busybox-1.33.0_tc_depmod.patch; do
	get "$BB/$f"
done
cd "$TCW/tools"
[ -d wasi-sdk-34.0-x86_64-linux ] || tar xzf "$TCW/dl/wasi-sdk-34.0-x86_64-linux.tar.gz"
[ -d binaryen-version_133 ] || tar xzf "$TCW/dl/binaryen-version_133-x86_64-linux.tar.gz"
echo "fetched into $TCW"
