import { setupWith, writeScript, runBench, benched, wrongBench, diceFor, toolsCase, mainLog, makeLog, wordCount, AUTHLOG } from './case.js';

const SCRIPT = `#!/bin/sh
[ $# -ge 1 ] || { echo "usage: hits.sh IP [LOG]" >&2; exit 2; }
log=\${2:-${AUTHLOG}}
[ -f "$log" ] || { echo "hits.sh: no such log: $log" >&2; exit 1; }
grep -cwF -- "$1" "$log"`;

function cases(code) {
  const c = toolsCase(code), d = diceFor(code, 'args');
  const main = mainLog(code);
  const near = `203.0.113.${d.int(2, 9)}`;
  const other = makeLog(d, { brutes: [{ ip: near, n: d.int(5, 12) }, { ip: near + d.int(0, 9), n: d.int(13, 25), win: 'root' }] });
  const spaced = makeLog(d, { brutes: [{ ip: c.ip, n: d.int(4, 15), win: c.account }] });
  const n = (text, ip) => `${wordCount(text, ip)}\n`;
  return {
    hits: [
      { args: [c.ip], out: n(main, c.ip) },
      { args: [c.decoy], out: n(main, c.decoy) },
      { args: ['10.0.2.11', 'auth.log'], dir: { 'auth.log': other }, out: n(other, '10.0.2.11') },
      { args: [near, 'auth.log'], dir: { 'auth.log': other }, out: n(other, near) },
      { args: [`192.0.2.${d.int(2, 250)}`, 'auth.log'], dir: { 'auth.log': other }, out: '0\n' },
    ],
    usage: [
      { args: [], out: '', exit: 2 },
      { args: [c.ip, 'missing.log'], out: '', exit: 1 },
      { args: [c.ip, 'auth.log'], dir: { 'auth.log': spaced }, out: n(spaced, c.ip), exit: 0 },
    ],
    spaces: [
      { args: [c.ip, 'old logs/auth log.1'], dir: { 'old logs/auth log.1': spaced }, out: n(spaced, c.ip) },
      { args: ['10.0.2.10', 'Mar 13.log'], dir: { 'Mar 13.log': other }, out: n(other, '10.0.2.10') },
    ],
  };
}

export default {
  id: 'args', title: 'Arguments', icon: 'args', tier: 2, requires: ['ctf'],
  blurb: 'Your first tool for the investigation: a script that takes arguments, and a bench that tests it.',
  skills: ['read arguments: $1, $2, $#', 'give a default with ${2:-...}', 'quote "$variables"', 'exit with a status'],
  setup: (code) => setupWith(code, 2, cases(code)),
  quests: [
    { id: 'hits', title: 'How many times?',
      intro: `You found the intruder by counting lines in \`${AUTHLOG}\` by hand. A script does that for any address. In a script, \`$1\` is the first argument, \`$2\` the second. The \`bench\` command tests a script on cases it keeps to itself.`,
      goal: `Write \`~/bin/hits.sh IP [LOG]\`: print how many lines of LOG mention IP. LOG is \`${AUTHLOG}\` when it is not given. Then pass \`bench hits ~/bin/hits.sh\`.`,
      try: SCRIPT,
      solve: () => [`mkdir -p ~/bin\n`, ...writeScript('hits.sh', SCRIPT), ...runBench('hits', 'hits.sh', 9)],
      hints: ['Start the file with `#!/bin/sh`, then one `grep -c` line. `${2:-default}` is `$2`, or the default when `$2` is empty. Make it executable with `chmod +x`.',
        'One case looks for an address that is the start of a longer one (`.5` inside `.51`). `grep -w` matches whole words only, and `-F` takes the text as it is instead of a pattern (in a pattern, `.` is any character).'],
      learn: '`$1`, `$2`, ... are the arguments; `${2:-x}` gives a default. `grep -c` counts matching lines, `-w` only whole words, `-F` fixed text.',
      par: 4, parTime: 420,
      wrong: wrongBench('hits', 9), check: benched('hits') },
    { id: 'usage', title: 'Say how',
      intro: 'A tool someone else runs should say how to use it when it is used wrong, and report failure with its exit status: 0 is success, anything else a failure.',
      goal: 'Make `hits.sh` print a usage line on stderr and exit with status 2 when it gets no arguments, and exit with status 1 when LOG does not exist. Pass `bench usage ~/bin/hits.sh`.',
      try: SCRIPT,
      solve: () => runBench('usage', 'hits.sh', 6),
      hints: ['`$#` is the number of arguments. `[ $# -ge 1 ]` tests it; `||` runs what follows only when the test fails. `>&2` sends a line to stderr, and `exit 2` ends the script with status 2.',
        '`[ -f "$log" ]` is true when the file exists. Nothing should go to stdout in these cases: the bench checks that it stays empty.'],
      learn: '`echo $?` after any command shows its exit status. `&&` and `||` act on it, and so do `if` and `while`. Errors go to stderr (`>&2`), so they do not end up in a pipe or a file.',
      par: 3, parTime: 300,
      wrong: wrongBench('usage', 6), check: benched('usage') },
    { id: 'spaces', title: 'Spaces',
      intro: 'Old logs were copied into folders with spaces in their names.',
      goal: 'Make `hits.sh` work with log names that contain spaces. Pass `bench spaces ~/bin/hits.sh`.',
      try: SCRIPT,
      solve: () => runBench('spaces', 'hits.sh', 5),
      hints: ['Without quotes the shell splits `$log` at spaces, and `grep` gets two file names. Put every variable in double quotes: `"$log"`.'],
      learn: 'Quote every `"$variable"` unless you want it split into words. It is the most common bug in shell scripts.',
      par: 2, parTime: 240,
      wrong: wrongBench('spaces', 5), check: benched('spaces') },
  ],
};
