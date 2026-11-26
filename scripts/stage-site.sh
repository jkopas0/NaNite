#!/bin/bash
# Assemble the publishable site into OUTDIR (default: _site):
#   web/ (without dev files) + licenses/ + source/ (GPL corresponding source)
# Run after build-all.sh and `npm ci` in web/.
set -euo pipefail
source "$(dirname "$0")/env.sh"
OUT="${1:-$PROJ/_site}"
rm -rf "$OUT"; mkdir -p "$OUT"

cd "$PROJ/web"
for need in rootfs.cpio.gz vendor/xterm.mjs vendor/addon-fit.mjs vendor/xterm.css; do
	[ -f "$need" ] || { echo "missing web/$need (run build-all.sh and npm ci in web/)"; exit 1; }
done
tar --exclude=node_modules --exclude=test --exclude=.claude \
	--exclude=package.json --exclude=package-lock.json -cf - . | tar -C "$OUT" -xf -

# licenses
mkdir -p "$OUT/licenses"
cp "$PROJ"/licenses/* "$OUT/licenses/"
cp "$PROJ/LICENSE" "$OUT/licenses/NaNite-LICENSE.txt"
cp "$PROJ/NOTICE.md" "$OUT/licenses/NOTICE.md"

# corresponding source for the GPL parts of the published binaries
mkdir -p "$OUT/source"
for f in busybox-1.36.1.tar.bz2 busybox-1.36.1_config_nosuid busybox-1.36.1_config_suid \
	busybox-1.27.1-wget-make-default-timeout-configurable.patch busybox-1.29.3_root_path.patch \
	busybox-1.33.0_modprobe.patch busybox-1.33.0_tc_depmod.patch; do
	cp "$TCW/dl/$f" "$OUT/source/"
done
cd "$PROJ"
if git rev-parse --is-inside-work-tree >/dev/null 2>&1 && git rev-parse HEAD >/dev/null 2>&1; then
	git archive --format=tar.gz --prefix=nanite/ -o "$OUT/source/nanite-src.tar.gz" HEAD
	git rev-parse HEAD > "$OUT/source/COMMIT"
else
	tar --exclude=web/node_modules --exclude=web/vendor --exclude=web/rootfs.cpio.gz --exclude=_site \
		--exclude=.git --transform 's,^\./,nanite/,' -czf "$OUT/source/nanite-src.tar.gz" .
fi
# keep the hand-written index page
cp "$PROJ/web/source/index.html" "$OUT/source/index.html"
du -sh "$OUT" | cut -f1 | xargs echo "staged site:"
