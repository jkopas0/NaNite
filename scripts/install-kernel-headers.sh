#!/bin/bash
# Install Linux UAPI headers into the sysroot. The wasm32 target uses the
# asm-generic ABI, so <asm/X.h> is a thin wrapper around <asm-generic/X.h>.
set -euo pipefail
source "$(dirname "$0")/env.sh"
SRCINC=/usr/include
[ -d $SRCINC/linux ] || { echo "need linux-libc-dev headers in $SRCINC"; exit 1; }
rm -rf "$SYSROOT/include/linux" "$SYSROOT/include/asm-generic" "$SYSROOT/include/asm" "$SYSROOT/include/mtd"
cp -r $SRCINC/linux $SRCINC/asm-generic "$SYSROOT/include/"
[ -d $SRCINC/mtd ] && cp -r $SRCINC/mtd "$SYSROOT/include/"
mkdir -p "$SYSROOT/include/asm"
for f in "$SYSROOT"/include/asm-generic/*.h; do
	b=$(basename "$f")
	echo "#include <asm-generic/$b>" > "$SYSROOT/include/asm/$b"
done
# Headers every arch must provide itself (no asm-generic version).
cat > "$SYSROOT/include/asm/byteorder.h" <<'EOF'
#ifndef _ASM_WASM32_BYTEORDER_H
#define _ASM_WASM32_BYTEORDER_H
#include <linux/byteorder/little_endian.h>
#endif
EOF
cat > "$SYSROOT/include/asm/sigcontext.h" <<'EOF'
#ifndef _ASM_WASM32_SIGCONTEXT_H
#define _ASM_WASM32_SIGCONTEXT_H
struct sigcontext { unsigned long gregs[32]; };
#endif
EOF
cat > "$SYSROOT/include/asm/ptrace.h" <<'EOF'
#ifndef _ASM_WASM32_PTRACE_H
#define _ASM_WASM32_PTRACE_H
struct user_regs_struct { unsigned long regs[32]; };
#endif
EOF
touch "$SYSROOT/include/asm/setup.h"
echo "kernel headers installed: $(ls "$SYSROOT/include/linux" | wc -l) linux, $(ls "$SYSROOT/include/asm" | wc -l) asm"
