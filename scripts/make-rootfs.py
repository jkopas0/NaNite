#!/usr/bin/env python3
"""Repack Tiny Core's rootfs.gz for the wasm kernel.

Everything is kept byte-for-byte (same paths, modes, owners, mtimes, device
nodes, symlinks) except native i386 executables, which are replaced:
  /bin/busybox, /bin/busybox.suid  -> BusyBox compiled to wasm (same config)
  other ELF programs               -> wasm builds from extras/ if present,
                                      otherwise a script stub
Tiny Core's native i386 shared libraries (glibc, util-linux, e2fsprogs, ...)
are never used by the wasm system. They are kept as-is unless
--strip-native-libs is given, which removes them (and with them the need to
redistribute their sources alongside the image).

--overlay DIR replaces files with the contents of DIR/<same path> (keeping
the original entry's mode, owner and mtime), or adds them if new.

The machine's hostname (Tiny Core's default is "box") is set by rewriting
/opt/bootsync.sh (where Tiny Core sets it), /etc/hostname and /etc/hosts.

--username renames the default account "tc" (passwd, shadow, sudoers,
gshadow and tc-config's default user).

usage: make-rootfs.py ROOTFS.gz OUTDIR/rootfs.cpio.gz BUSYBOX.wasm BUSYBOX_SUID.wasm [EXTRAS_DIR]
                      [--hostname NAME] [--username NAME] [--overlay DIR] [--strip-native-libs]
"""
import gzip, os, stat, sys

args = sys.argv[1:]
def option(name):
    if name not in args:
        return None
    i = args.index(name)
    v = args[i + 1]
    del args[i:i + 2]
    return v
def flag(name):
    if name not in args:
        return False
    args.remove(name)
    return True
hostname = option('--hostname')
username = option('--username')
overlay = option('--overlay')
strip_libs = flag('--strip-native-libs')
src, out, bb, bbsuid = args[0:4]
extras = args[4] if len(args) > 4 else None

data = gzip.open(src).read()
entries = []
off = 0
while True:
    h = data[off:off + 110]
    assert h[:6] in (b'070701', b'070702'), (off, h[:6])
    f = [int(h[6 + i * 8:14 + i * 8], 16) for i in range(13)]
    namesize = f[11]
    name = data[off + 110:off + 110 + namesize - 1].decode()
    off = (off + 110 + namesize + 3) & ~3
    body = data[off:off + f[6]]
    off = (off + f[6] + 3) & ~3
    if name == 'TRAILER!!!':
        break
    entries.append([name, f, body])

def is_elf(b): return b[:4] == b'\x7fELF'
def is_so(name): return '.so' in os.path.basename(name)

stripped = 0
if strip_libs:
    keep = []
    for e in entries:
        name, f = e[0], e[1]
        if is_so(name) and (stat.S_ISREG(f[1]) or stat.S_ISLNK(f[1])) and \
                (name.startswith('lib/') or name.startswith('usr/lib/')):
            stripped += 1
            continue
        keep.append(e)
    entries = keep

if overlay:
    byname = {e[0]: e for e in entries}
    for dirpath, _, files in os.walk(overlay):
        for fn in files:
            full = os.path.join(dirpath, fn)
            rel = os.path.relpath(full, overlay).replace(os.sep, '/')
            body = open(full, 'rb').read()
            if rel in byname:
                e = byname[rel]
                e[2] = body
                e[1][6] = len(body)
            else:
                f = [0x300000 + len(entries), stat.S_IFREG | 0o644, 0, 0, 1, int(os.path.getmtime(full)),
                     len(body), 0, 0, 0, 0, 0, 0]
                entries.append([rel, f, body])

if hostname:
    for e in entries:
        if e[0] == 'etc/hostname':
            e[2] = (hostname + '\n').encode()
        elif e[0] == 'etc/hosts':
            e[2] = e[2].replace(b'127.0.0.1\tbox\t', b'127.0.0.1\t' + hostname.encode() + b'\t')
        elif e[0] == 'opt/bootsync.sh':
            # Tiny Core's own place for the hostname: sethostname rewrites
            # /etc/hostname and /etc/hosts at the end of every boot
            e[2] = e[2].replace(b'/usr/bin/sethostname box\n', b'/usr/bin/sethostname ' + hostname.encode() + b'\n')
        else:
            continue
        e[1][6] = len(e[2])

if username and username != 'tc':
    # Rename Tiny Core's default account "tc" (uid 1001, group staff) everywhere
    # it is defined, and make tc-config's default user match so it neither
    # re-creates "tc" nor logs it in.
    u = username.encode()
    edits = {
        'etc/passwd': [(b'\ntc:x:1001:50:Linux User,,,:/home/tc:', b'\n' + u + b':x:1001:50:Linux User,,,:/home/' + u + b':')],
        'etc/shadow': [(b'\ntc::', b'\n' + u + b'::')],
        'etc/sudoers': [(b'\ntc\tALL=NOPASSWD: ALL', b'\n' + u + b'\tALL=NOPASSWD: ALL')],
        'etc/gshadow': [(b'floppy:!::tc\n', b'floppy:!::' + u + b'\n')],
        'etc/init.d/tc-config': [(b'USER="tc"', b'USER="' + u + b'"')],
    }
    for e in entries:
        for old, new in edits.get(e[0], []):
            if old not in e[2]:
                sys.exit(f"--username: expected text not found in {e[0]}: {old!r}")
            e[2] = e[2].replace(old, new)
            e[1][6] = len(e[2])

STUB = b'#!/bin/busybox ash\nexit 0\n'
replaced = []
for e in entries:
    name, f, body = e
    if not stat.S_ISREG(f[1]) or not is_elf(body):
        continue
    if name == 'bin/busybox':
        e[2] = open(bb, 'rb').read()
    elif name == 'bin/busybox.suid':
        e[2] = open(bbsuid, 'rb').read()
    elif is_so(name):
        continue
    else:
        base = os.path.basename(name)
        cand = os.path.join(extras, base + '.wasm') if extras else None
        if cand and os.path.exists(cand):
            e[2] = open(cand, 'rb').read()
        elif extras and os.path.exists(os.path.join(extras, base + '.sh')):
            e[2] = open(os.path.join(extras, base + '.sh'), 'rb').read()
        else:
            e[2] = STUB
    replaced.append(name)
    f[6] = len(e[2])

def hdr(f, name):
    nb = name.encode() + b'\0'
    f = list(f)
    f[11] = len(nb)
    s = b'070701' + b''.join(b'%08X' % x for x in f)
    pad = (4 - (110 + len(nb)) % 4) % 4
    return s + nb + b'\0' * pad

buf = bytearray()
for name, f, body in entries:
    buf += hdr(f, name)
    buf += body + b'\0' * ((4 - len(body) % 4) % 4)
buf += hdr([0] * 13, 'TRAILER!!!')
buf += b'\0' * ((512 - len(buf) % 512) % 512)

os.makedirs(os.path.dirname(out) or '.', exist_ok=True)
with gzip.open(out, 'wb', compresslevel=9) as g:
    g.write(bytes(buf))
print(f"{len(entries)} entries, replaced {len(replaced)} executables, stripped {stripped} native libs"
      f" -> {out} ({os.path.getsize(out)} bytes)")
for r in replaced:
    print("  ", r)
