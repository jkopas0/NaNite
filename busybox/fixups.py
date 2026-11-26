#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-2.0-only
# This file modifies BusyBox and is licensed under GPL-2.0, like BusyBox.
"""Source fixups applied to BusyBox 1.36.1 after Tiny Core's patches.

Tiny Core builds BusyBox against glibc. Our libc is musl, which lacks
the GNU regex API used by vi's regex search and REG_STARTEND. Rather
than disabling the feature (which would change vi's behaviour), these
re-implement the same semantics on top of POSIX regcomp/regexec.
"""
import sys, pathlib

root = pathlib.Path(sys.argv[1])

def sub(path, old, new, count=1):
    p = root / path
    s = p.read_text()
    if s.count(old) != count:
        sys.exit(f"fixup failed in {path}: expected {count} match(es), found {s.count(old)}:\n{old[:200]}")
    p.write_text(s.replace(old, new))

# --- vi: char_search() with GNU re_search -> POSIX ---------------------
old_head = """static char *char_search(char *p, const char *pat, int dir_and_range)
{
	struct re_pattern_buffer preg;
	const char *err;
	char *q;
	int i, size, range, start;

	re_syntax_options = RE_SYNTAX_POSIX_BASIC & (~RE_DOT_NEWLINE);
	if (ignorecase)
		re_syntax_options |= RE_ICASE;

	memset(&preg, 0, sizeof(preg));
	err = re_compile_pattern(pat, strlen(pat), &preg);
	preg.not_bol = p != text;
	preg.not_eol = p != end - 1;
	if (err != NULL) {
		status_line_bold("bad search pattern '%s': %s", pat, err);
		return p;
	}
"""
new_head = """static char *char_search(char *p, const char *pat, int dir_and_range)
{
	/* GNU re_compile_pattern(RE_SYNTAX_POSIX_BASIC & ~RE_DOT_NEWLINE)
	 * always anchors at newlines: that is POSIX BRE + REG_NEWLINE. */
	regex_t preg;
	regmatch_t m;
	char *q, *buf;
	int i, size, range, start, err, not_bol, not_eol;

	err = regcomp(&preg, pat, REG_NEWLINE | (ignorecase ? REG_ICASE : 0));
	not_bol = p != text;
	not_eol = p != end - 1;
	if (err != 0) {
		char ebuf[128];
		regerror(err, &preg, ebuf, sizeof(ebuf));
		status_line_bold("bad search pattern '%s': %s", pat, ebuf);
		return p;
	}
"""
sub("editors/vi.c", old_head, new_head)

old_tail = """	i = re_search(&preg, q, size, start, range, /*struct re_registers*:*/ NULL);
	regfree(&preg);
	return i < 0 ? NULL : q + i;
}"""
new_tail = """	/* Emulate re_search(&preg, q, size, start, range, NULL) */
	buf = xmalloc(size + 1);
	memcpy(buf, q, size);
	buf[size] = '\\0';
	i = -1;
	{
		int lo = range < 0 ? start + range : start;
		int hi = range < 0 ? start : start + range;
		int pos = lo;
		while (pos <= hi && pos <= size) {
			int ef = ((pos == 0 ? not_bol : buf[pos - 1] != '\\n') ? REG_NOTBOL : 0)
				| (not_eol ? REG_NOTEOL : 0);
			if (regexec(&preg, buf + pos, 1, &m, ef) != 0)
				break;
			if (pos + m.rm_so > hi)
				break;
			i = pos + m.rm_so;
			if (range >= 0)
				break;	/* forward: leftmost match wins */
			pos = i + 1;	/* backward: keep the last start <= hi */
		}
	}
	free(buf);
	regfree(&preg);
	return i < 0 ? NULL : q + i;
}"""
sub("editors/vi.c", old_tail, new_tail)

# --- vi: regex_search() used REG_STARTEND to bound the match to a line --
old_se = """	regmatch[0].rm_so = 0;
	regmatch[0].rm_eo = end_line(q) - q;
	if (regexec(preg, q, MAX_SUBPATTERN, regmatch, REG_STARTEND) != 0)
		return found;
"""
new_se = """	{
		/* musl has no REG_STARTEND: match against a copy of the line */
		size_t linelen = end_line(q) - q;
		char *line = xstrndup(q, linelen);
		int rc = regexec(preg, line, MAX_SUBPATTERN, regmatch, 0);
		free(line);
		if (rc != 0)
			return found;
	}
"""
sub("editors/vi.c", old_se, new_se)

# --- trylink: wasm-ld has no archive groups (it resolves archives
# order-independently anyway) and no link map/verbose mode. ------------
sub("scripts/trylink", 'START_GROUP="-Wl,--start-group"', 'START_GROUP=""')
sub("scripts/trylink", 'END_GROUP="-Wl,--end-group"', 'END_GROUP=""')
sub("scripts/trylink", 'echo "-Wl,--warn-common -Wl,-Map,$EXE.map -Wl,--verbose"', 'echo ""')

print("busybox fixups applied")
