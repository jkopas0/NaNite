import { setupWith, writeScript, runBench, benched, wrongBench, diceFor, makeLog, failCounts, outsideIp } from './case.js';

// the first version reads its input once, straight through a pipeline
const REPORT = `#!/bin/sh
set -eu
usage() { echo "usage: report.sh [-n N] [-o FILE] [LOG]" >&2; exit 2; }
n=3
out=
while getopts n:o: opt; do
  case $opt in
    n) n=$OPTARG ;;
    o) out=$OPTARG ;;
    *) usage ;;
  esac
done
shift $((OPTIND - 1))
case $n in ''|*[!0-9]*) usage ;; esac
report() {
  grep "Failed password" "\${1:--}" | grep -o 'from [0-9.]*' | awk '{print $2}' | sort | uniq -c | sort -rn | head -n "$n"
}
if [ -n "$out" ]; then report "$@" > "$out"; else report "$@"; fi`;

// -t needs the input twice (the top list, then the total), and stdin can be
// read only once: so the input goes into a temp file, which must not be left behind
const REPORT_T = `#!/bin/sh
set -eu
usage() { echo "usage: report.sh [-n N] [-o FILE] [-t] [LOG]" >&2; exit 2; }
n=3
out=
total=
while getopts n:o:t opt; do
  case $opt in
    n) n=$OPTARG ;;
    o) out=$OPTARG ;;
    t) total=1 ;;
    *) usage ;;
  esac
done
shift $((OPTIND - 1))
case $n in ''|*[!0-9]*) usage ;; esac
tmp=$(mktemp)
trap 'rm -f "$tmp"' EXIT
trap 'rm -f "$tmp"; exit 1' INT TERM
cat "\${1:--}" > "$tmp"
report() {
  grep "Failed password" "$tmp" | grep -o 'from [0-9.]*' | awk '{print $2}' | sort | uniq -c | sort -rn | head -n "$n"
  if [ -n "$total" ]; then echo "total $(grep -c 'Failed password' "$tmp")"; fi
}
if [ -n "$out" ]; then report > "$out"; else report; fi`;

const PATH = '~/bin/report.sh';
const top = (text, n) => failCounts(text).slice(0, n).map(([ip, k]) => `${k} ${ip}`).join('\n') + '\n';

function cases(code) {
  const d = diceFor(code, 'robust');
  const ns = [];
  const brutes = Array.from({ length: 4 }, () => { let n; do n = d.int(9, 40); while (ns.includes(n)); ns.push(n); return { ip: outsideIp(d), n }; });
  const log = makeLog(d, { brutes, staff: ['alice', 'bob'] });
  const dir = { 'auth.log': log };
  const total = `total ${failCounts(log).reduce((a, [, k]) => a + k, 0)}\n`;
  return {
    opts: [
      { args: ['auth.log'], dir, out: top(log, 3) },
      { args: ['-n', '1', 'auth.log'], dir, out: top(log, 1) },
      { args: ['-n', '2'], stdin: log, out: top(log, 2) },
      { args: ['-x', 'auth.log'], dir, out: '', exit: 2 },
      { args: ['-n', 'many', 'auth.log'], dir, out: '', exit: 2 },
      { args: ['-o', 'top.txt', '-n', '2', 'auth.log'], dir, out: '', show: ['top.txt'], files: { 'top.txt': top(log, 2) } },
    ],
    clean: [
      { args: ['-t', '-n', '2', 'auth.log'], dir, out: top(log, 2) + total, tmpclean: true },
      { args: ['-n', '4', '-t'], stdin: log, out: top(log, 4) + total, tmpclean: true },
      { args: ['-n', '2'], stdin: log, out: top(log, 2), tmpclean: true },
      { args: ['-t', '-o', 'top.txt'], stdin: log, out: '', tmpclean: true, show: ['top.txt'], files: { 'top.txt': top(log, 3) + total } },
      { args: ['-x'], stdin: log, out: '', exit: 2, tmpclean: true },
      { args: ['-t', '-n', '1'], stdin: log, kill: 1, tmpclean: true },
    ],
  };
}

export default {
  id: 'robust', title: 'Defensive scripts', icon: 'shield', tier: 4, requires: ['branch', 'loops'],
  blurb: 'Options like real commands have, and scripts that clean up after themselves even when they are stopped.',
  skills: ['parse options with getopts', 'stop on errors with set -eu', 'make temp files with mktemp', 'clean up with trap'],
  setup: (code) => setupWith(code, 4, cases(code)),
  quests: [
    { id: 'opts', title: 'Options',
      intro: 'Real commands take options: `head -n 5`, `sort -r`. The shell\'s `getopts` reads them for you: `while getopts n:o: opt; do case $opt in ...; esac; done`. `n:` means `-n` takes a value, which arrives in `$OPTARG`.',
      goal: 'Write `~/bin/report.sh [-n N] [-o FILE] [LOG]`: the N (default 3) addresses with the most failed attempts, as `COUNT ADDRESS`. Without LOG it reads stdin. `-o FILE` writes the report to FILE instead of stdout. An unknown option, or an N that is not a number, prints a usage line on stderr and exits with status 2. Pass `bench opts ~/bin/report.sh`.',
      solve: () => [...writeScript('report.sh', REPORT), ...runBench('opts', 'report.sh', 11)],
      hints: ['After the `getopts` loop, `shift $((OPTIND - 1))` drops the options, so the log name is `$1` again.',
        '`cat "${1:--}"` reads the file, or stdin when there is none (`-` means stdin to most commands). `case $n in \'\'|*[!0-9]*) ...` catches a value that is not a number.'],
      learn: '`getopts` handles `-n 3`, `-n3` and options in any order, and complains about unknown ones. `shift` moves the remaining arguments down.',
      par: 4, parTime: 900,
      wrong: wrongBench('opts', 11), check: benched('opts') },
    { id: 'clean', title: 'Leave no trace',
      intro: 'Stdin can be read only once: what a pipeline has read is gone. A script that needs its input twice keeps a copy in a temp file. `mktemp` makes one with a name nobody else uses, in `$TMPDIR`; `trap` runs commands when the script exits or gets a signal.',
      goal: 'Give `report.sh` a new option `-t`: after the top list, print `total N`, the number of all failed attempts. It must work on stdin too, so keep a copy of the input in a temp file made by `mktemp`. Leave nothing behind, even when the script fails or is stopped with SIGTERM half way. Pass `bench clean ~/bin/report.sh`.',
      solve: () => [...writeScript('report.sh', REPORT_T), ...runBench('clean', 'report.sh', 14)],
      hints: ['In `getopts`, a letter without `:` is an option without a value: `n:o:t`. Copy the input once with `cat "${1:--}" > "$tmp"`, then read `$tmp` as often as you like.',
        '`tmp=$(mktemp)`, then `trap \'rm -f "$tmp"\' EXIT` removes it whenever the script exits. A signal ends the script without running the EXIT trap in every shell: `trap \'rm -f "$tmp"; exit 1\' INT TERM` handles signals as well.'],
      learn: '`set -eu` stops a script at the first failing command or unset variable, and `trap ... EXIT INT TERM` makes sure it cleans up anyway. Together they are the start of most serious scripts.',
      paths: [PATH], par: 3, parTime: 600,
      // without the signal trap, the kill case leaves the temp file behind
      wrong: () => [...writeScript('wrong.sh', REPORT_T.replace(/^trap .* INT TERM$/m, '')), ...runBench('clean', 'wrong.sh', 17)],
      check: (s) => benched('clean')(s) && /mktemp/.test(s.files[PATH]?.text || '') && /\btrap\b/.test(s.files[PATH]?.text || ''),
      nudge: (s) => benched('clean')(s) ? 'The bench is happy, but `report.sh` should make its copy with `mktemp` and clean it up with `trap`.' : '' },
  ],
};
