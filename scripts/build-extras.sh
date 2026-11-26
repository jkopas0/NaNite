#!/bin/bash
# Build the replacements for Tiny Core's non-BusyBox native programs.
set -euo pipefail
source "$(dirname "$0")/env.sh"
OUT="$BUILD/extras"; rm -rf "$OUT"; mkdir -p "$OUT" "$BUILD/extras-obj"
CC="$CLANG $TARGET_CFLAGS --sysroot=$SYSROOT -D__linux__ -D__linux -D__unix__ -D__unix -Oz -Wall -Wno-unused-result"
LDF="-Wl,--undefined=__main_argc_argv -Wl,--export=__stack_pointer -Wl,--export=__heap_base -Wl,--export-table -Wl,-z,stack-size=262144 -Wl,--stack-first -Wl,--gc-sections"

build() {   # build NAME SRC
	$CC "$2" -o "$BUILD/extras-obj/$1" $LDF
	"$WASM_OPT" "$BUILD/extras-obj/$1" --asyncify --pass-arg=asyncify-imports@env.__syscall -Oz --strip-debug -o "$BUILD/extras-obj/$1.wasm"
}
build sudo "$PROJ/extras/sudo.c"
build tcextras "$PROJ/extras/tcextras.c"
cp "$BUILD/extras-obj/sudo.wasm" "$OUT/sudo.wasm"
for n in udevd udevadm blkid ldconfig loadcpufreq rotdash autoscan-devices locale uuidgen \
	e2fsck mke2fs tune2fs mklost+found bcrypt zsync pccardctl pcmcia-check-broken-cis \
	pcmcia-socket-startup visudo; do
	cp "$BUILD/extras-obj/tcextras.wasm" "$OUT/$n.wasm"
done
ls -la "$OUT" | head -5
