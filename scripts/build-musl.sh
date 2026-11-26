#!/bin/bash
# Build musl 1.2.5 for the wasm32 "linux" ABI into $SYSROOT.
set -euo pipefail
source "$(dirname "$0")/env.sh"

SRC="$BUILD/musl"
rm -rf "$SRC"; mkdir -p "$BUILD"
tar xzf "$TCW/dl/musl-1.2.5.tar.gz" -C "$BUILD"
mv "$BUILD/musl-1.2.5" "$SRC"
cp -r "$PROJ/musl/." "$SRC/"
python3 "$PROJ/musl/fixups.py" "$SRC"
rm -f "$SRC/fixups.py"
# wasm has no floating point environment: use the generic soft-float one.
rm -f "$SRC/arch/wasm32/bits/fenv.h"

cat > "$SRC/config.mak" <<EOF
ARCH = wasm32
prefix = $SYSROOT
includedir = \$(prefix)/include
libdir = \$(prefix)/lib
CC = $CLANG $TARGET_CFLAGS
AR = $WASI_SDK/bin/llvm-ar
RANLIB = $WASI_SDK/bin/llvm-ranlib
CFLAGS_AUTO = -Os -pipe -fno-stack-protector -ffunction-sections -fdata-sections -Wno-shift-op-parentheses -Wno-bitwise-op-parentheses -Wno-logical-op-parentheses -Wno-string-plus-int -Wno-dangling-else -Wno-unknown-pragmas -Wno-ignored-attributes -Wno-unsupported-floating-point-opt -Wno-int-conversion -Wno-incompatible-pointer-types
CFLAGS_C99FSE = -std=c99 -nostdinc -ffreestanding -fexcess-precision=standard -frounding-math
CFLAGS_MEMOPS = -fno-builtin
LIBCC =
SHARED_LIBS =
EOF

cd "$SRC"
make -s -j"$(nproc)" lib/libc.a lib/crt1.o 2>&1 | grep -E 'error:' | head -60 || true
make -s -j"$(nproc)" lib/libc.a lib/crt1.o >/dev/null
rm -rf "$SYSROOT"; mkdir -p "$SYSROOT/lib"
make install-headers >/dev/null
cp lib/libc.a lib/crt1.o "$SYSROOT/lib/"
for l in m rt pthread crypt util xnet resolv dl; do "$WASI_SDK/bin/llvm-ar" rc "$SYSROOT/lib/lib$l.a"; done
# Let the clang driver find compiler-rt builtins for this triple.
RTDIR="$(dirname "$(dirname "$RTLIB")")/wasm32-unknown-unknown"
mkdir -p "$RTDIR"; cp "$RTLIB" "$RTDIR/libclang_rt.builtins.a"
echo "musl installed to $SYSROOT"
