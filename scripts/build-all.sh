#!/bin/bash
# Full build: musl -> kernel headers -> BusyBox (both variants) -> extras -> rootfs.
# Run inside WSL/Linux after scripts/fetch.sh.
set -euo pipefail
here="$(dirname "$0")"
source "$here/env.sh"
bash "$here/build-musl.sh"
bash "$here/install-kernel-headers.sh"
bash "$here/build-busybox.sh" all
bash "$here/build-extras.sh"
python3 "$here/make-rootfs.py" "$TCW/dl/rootfs.gz" "$PROJ/web/rootfs.cpio.gz" \
	"$BUILD/out/busybox.wasm" "$BUILD/out/busybox.suid.wasm" "$BUILD/extras" \
	--hostname "${TC_HOSTNAME:-nanite}" --username "${TC_USERNAME:-user}" \
	--overlay "$PROJ/rootfs-overlay" --strip-native-libs | head -1
