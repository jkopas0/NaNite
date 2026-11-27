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

# DNS: with no reachable nameserver (offline, only the 127.0.0.1 default)
# the kernel answers the query with "connection refused". glibc gives up at
# once ("bad address"); musl would keep polling until its 5s timeout.
sub("src/network/res_msend.c",
    "\t\t\trlen = recvmsg(fd, &mh, 0);\n\t\t\tif (rlen < 0) break;\n",
    "\t\t\trlen = recvmsg(fd, &mh, 0);\n"
    "\t\t\tif (rlen < 0) {\n"
    "\t\t\t\tif (errno == ECONNREFUSED && nns == 1) goto out;\n"
    "\t\t\t\tbreak;\n"
    "\t\t\t}\n")
# ...and that error only reaches a connected UDP socket, so connect it when
# there is a single nameserver, as glibc's resolver always does.
sub("src/network/res_msend.c",
    "\t/* Past this point, there are no errors. Each individual query will\n",
    "\tif (nns == 1) connect(fd, (void *)ns, sl);\n\n"
    "\t/* Past this point, there are no errors. Each individual query will\n")
# res_init(): musl's is a no-op and leaves _res empty, so BusyBox nslookup
# prints "can't resolve '(null)'" for its server line. Fill _res from
# /etc/resolv.conf as glibc does (127.0.0.1 when no nameserver is listed).
sub("src/network/res_init.c",
    "#include <resolv.h>\n\nint res_init()\n{\n\treturn 0;\n}\n",
    "#include <resolv.h>\n#include <string.h>\n#include <netinet/in.h>\n#include \"lookup.h\"\n\n"
    "int res_init()\n{\n"
    "\tstruct resolvconf conf;\n"
    "\tunsigned i;\n"
    "\tif (__get_resolv_conf(&conf, 0, 0) < 0) return -1;\n"
    "\t_res.nscount = 0;\n"
    "\tfor (i = 0; i < conf.nns && _res.nscount < MAXNS; i++) {\n"
    "\t\tstruct sockaddr_in *sin;\n"
    "\t\tif (conf.ns[i].family != AF_INET) continue;\n"
    "\t\tsin = &_res.nsaddr_list[_res.nscount++];\n"
    "\t\tmemset(sin, 0, sizeof *sin);\n"
    "\t\tsin->sin_family = AF_INET;\n"
    "\t\tsin->sin_port = htons(53);\n"
    "\t\tmemcpy(&sin->sin_addr, conf.ns[i].addr, 4);\n"
    "\t}\n"
    "\t_res.retrans = conf.timeout;\n"
    "\t_res.retry = conf.attempts;\n"
    "\t_res.ndots = conf.ndots;\n"
    "\t_res.options |= RES_INIT;\n"
    "\treturn 0;\n}\n")
print("musl fixups applied")
