#!/bin/bash
# Build Tiny Core's BusyBox 1.36.1 (both the nosuid and suid binaries,
# with Tiny Core's patches and configs) for wasm32, then Asyncify it.
#   usage: build-busybox.sh [nosuid|suid|all]
set -euo pipefail
source "$(dirname "$0")/env.sh"
WHICH="${1:-all}"
# Reproduce Tiny Core's build timestamp in the BusyBox banner:
# "BusyBox v1.36.1 (2024-01-28 10:36:06 UTC)"
export SOURCE_DATE_EPOCH=1706438166 TZ=UTC
OUT="$BUILD/out"; mkdir -p "$OUT"

# clang's wasm32-unknown-unknown driver links $SYSROOT/lib/crt1.o, -lc
# and compiler-rt builtins by itself (see build-musl.sh for the latter).
LINKFLAGS="-Wl,--undefined=__main_argc_argv -Wl,--export=__stack_pointer -Wl,--export=__heap_base -Wl,--export-table \
 -Wl,-z,stack-size=1048576 -Wl,--stack-first -Wl,--no-entry"

build_variant() {
	local v="$1" dir="$BUILD/busybox-$1"
	rm -rf "$dir"; mkdir -p "$dir"
	tar xjf "$TCW/dl/busybox-1.36.1.tar.bz2" -C "$dir" --strip-components=1
	cd "$dir"
	patch -sNp1 -i "$TCW/dl/busybox-1.27.1-wget-make-default-timeout-configurable.patch"
	patch -sNp1 -i "$TCW/dl/busybox-1.29.3_root_path.patch"
	patch -sNp1 -i "$TCW/dl/busybox-1.33.0_modprobe.patch"
	patch -sNp0 -i "$TCW/dl/busybox-1.33.0_tc_depmod.patch"
	python3 "$PROJ/busybox/fixups.py" "$dir"
	cp "$TCW/dl/busybox-1.36.1_config_$v" .config
	# Sun RPC (NFS mounts, inetd RPC services) does not exist in musl.
	sed -i -e 's/^CONFIG_FEATURE_MOUNT_NFS=y/# CONFIG_FEATURE_MOUNT_NFS is not set/' \
	       -e 's/^CONFIG_FEATURE_INETD_RPC=y/# CONFIG_FEATURE_INETD_RPC is not set/' \
	       -e 's/^CONFIG_CROSS_COMPILER_PREFIX=.*/CONFIG_CROSS_COMPILER_PREFIX=""/' \
	       -e 's/^CONFIG_STATIC=y/# CONFIG_STATIC is not set/' \
	       -e 's/^CONFIG_PIE=y/# CONFIG_PIE is not set/' .config
	local CC="$CLANG $TARGET_CFLAGS --sysroot=$SYSROOT -D__linux__ -D__linux -D__unix__ -D__unix -Wno-string-plus-int -Wno-ignored-optimization-argument -Wno-unused-command-line-argument -Wno-format-security"
	set +o pipefail
	yes "" | make -s HOSTCC=gcc CC="$CC" oldconfig >/dev/null
	set -o pipefail
	make -j"$(nproc)" HOSTCC=gcc CC="$CC" AR="$WASI_SDK/bin/llvm-ar" \
		LDFLAGS="$LINKFLAGS" LDLIBS="" SKIP_STRIP=y busybox_unstripped 2>&1 \
		| grep -E 'error|warning: implicit|undefined' | grep -v '^  ' | head -80 || true
	[ -f busybox_unstripped ] || { echo "BUILD FAILED ($v)"; exit 1; }
	local name=busybox; [ "$v" = suid ] && name=busybox.suid
	"$WASM_OPT" busybox_unstripped --asyncify \
		--pass-arg=asyncify-imports@env.__syscall -O2 --strip-debug \
		-o "$OUT/$name.wasm"
	ls -la busybox_unstripped "$OUT/$name.wasm"
}

case "$WHICH" in
	nosuid|suid) build_variant "$WHICH" ;;
	all) build_variant nosuid; build_variant suid ;;
esac
