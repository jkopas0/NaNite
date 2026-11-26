#!/usr/bin/env python3
"""Behavioural fixups to musl so programs act as they do on Tiny Core,
whose native userland uses glibc."""
import sys, pathlib

root = pathlib.Path(sys.argv[1])

def sub(path, old, new):
    p = root / path
    s = p.read_text()
    if s.count(old) != 1:
        sys.exit(f"musl fixup failed in {path}: {s.count(old)} matches")
    p.write_text(s.replace(old, new))

# DNS: with no network the only nameserver is the 127.0.0.1 default and the
# kernel answers the query with "connection refused". glibc gives up at
# once ("bad address"); musl would keep polling until its 5s timeout.
sub("src/network/res_msend.c",
    "\t\t\trlen = recvmsg(fd, &mh, 0);\n\t\t\tif (rlen < 0) break;\n",
    "\t\t\trlen = recvmsg(fd, &mh, 0);\n"
    "\t\t\tif (rlen < 0) {\n"
    "\t\t\t\tif (errno == ECONNREFUSED && nns == 1) goto out;\n"
    "\t\t\t\tbreak;\n"
    "\t\t\t}\n")
print("musl fixups applied")
