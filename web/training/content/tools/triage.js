import { setupWith, writeScript, runBench, benched, wrongBench, diceFor, toolsCase, makeLog, entries, isOffice, outsideIp } from './case.js';
import { gzip, b64, utf8 } from '../../lib.js';

const TRIAGE = `#!/bin/sh
set -u
dir=$1
all=$(mktemp)
acc=$(mktemp)
trap 'rm -f "$all" "$acc"' EXIT
for f in "$dir"/auth.log*; do
  [ -f "$f" ] || continue
  case $f in
    *.gz) zcat "$f" ;;
    *) cat "$f" ;;
  esac
done > "$all"
echo "failed=$(grep -c 'Failed password' "$all")"
guessers=$(grep 'Failed password' "$all" | grep -o 'from [0-9.]*' | awk '{print $2}' | grep -v '^10\\.0\\.2\\.' | sort | uniq -c | awk '$1 >= 10 {print $2}' | sort)
echo "guessers=$(echo $guessers)"
for ip in $guessers; do grep -F "from $ip port" "$all" | grep 'Accepted password'; done > "$acc"
echo "breached=$(awk '{print $9 "@" $11}' "$acc" | sort -u | tr '\\n' ' ' | sed 's/ $//')"
first=$(sort "$acc" | head -n 1 | awk '{print $1, $2, $3}')
echo "first=\${first:-none}"`;

// what triage.sh should print for these log texts (oldest file first)
function report(texts) {
  const es = texts.flatMap(t => entries(t)).filter(e => !e.other);
  const fails = new Map();
  for (const e of es) if (!e.ok) fails.set(e.ip, (fails.get(e.ip) || 0) + 1);
  const guessers = [...fails].filter(([ip, n]) => n >= 10 && !isOffice(ip)).map(([ip]) => ip).sort();
  const wins = es.filter(e => e.ok && guessers.includes(e.ip));
  const breached = [...new Set(wins.map(e => `${e.user}@${e.ip}`))].sort();
  const first = wins.map(e => e.stamp.replace(/ +/g, ' ')).sort()[0];
  return `failed=${es.filter(e => !e.ok).length}\nguessers=${guessers.join(' ')}\nbreached=${breached.join(' ')}\nfirst=${first || 'none'}\n`;
}

async function cases(code) {
  const c = toolsCase(code), d = diceFor(code, 'triage');
  const gz = async (text) => ({ b64: b64(await gzip(utf8(text))) });
  // three days of logs, the oldest compressed: the intruder on the 13th, a
  // guesser that never got in on the 12th, and a slow one spread over two days
  const slow = outsideIp(d), traveller = outsideIp(d);
  const d12 = makeLog(d, { day: 12, brutes: [{ ip: c.decoy, n: d.int(30, 45) }, { ip: slow, n: 6 }] });
  const d13 = makeLog(d, { day: 13, brutes: [{ ip: c.ip, n: d.int(20, 30), win: c.account }, { ip: slow, n: 4, win: 'user' }] });
  const d14 = makeLog(d, { day: 14, brutes: [{ ip: traveller, n: 3, win: 'carol' }] });
  // two intruders, one in with two accounts
  const a = outsideIp(d), b = outsideIp(d);
  const twin = makeLog(d, { brutes: [{ ip: a, n: 15, win: 'root' }, { ip: b, n: 22, win: 'backup' }, { ip: a, n: 10, win: 'user' }] });
  const office = makeLog(d, { staff: ['alice', 'bob', 'carol', 'bobby'] });
  return {
    triage: [
      { args: ['logs'], dir: { 'logs/auth.log': d14, 'logs/auth.log.1': d13, 'logs/auth.log.2.gz': await gz(d12) }, out: report([d12, d13, d14]) },
      { args: ['incident logs'], dir: { 'incident logs/auth.log': twin }, out: report([twin]) },
      { args: ['quiet'], dir: { 'quiet/auth.log': office, 'quiet/auth.log.1.gz': await gz(office) }, out: report([office, office]) },
      { args: ['empty'], dir: { 'empty/README': 'no logs here\n' }, out: report([]) },
    ],
  };
}

export default {
  id: 'triage', title: 'Triage kit', icon: 'kit', tier: 5, requires: ['parse', 'watch'],
  blurb: 'One script that sums up a break-in from a folder of logs, old and compressed ones included. Ready for the real thing.',
  skills: ['combine plain and gzipped logs', 'join loops, pipelines and awk in one tool', 'handle empty input and odd names'],
  setup: async (code) => setupWith(code, 5, await cases(code)),
  quests: [
    { id: 'triage', title: 'Triage kit',
      intro: 'Logs get rotated: `auth.log` is today, `auth.log.1` yesterday, and older ones are compressed, like `auth.log.2.gz`.',
      goal: 'Write `~/bin/triage.sh DIR`. It reads every `auth.log*` file in DIR and prints four lines: `failed=` the number of failed attempts; `guessers=` the outside addresses with at least 10 failed attempts in all, sorted, separated by spaces; `breached=` every `USER@ADDRESS` that a guesser logged in as, sorted, separated by spaces; `first=` the time stamp (like `Mar 13 02:11:09`) of the earliest of those logins, or `none`. Pass `bench triage ~/bin/triage.sh`.',
      solve: () => [...writeScript('triage.sh', TRIAGE), ...runBench('triage', 'triage.sh', 9)],
      hints: ['`zcat` prints a gzipped file. Put all the logs together in one temp file first; then every question is a pipeline over that one file.',
        'A guesser may be spread over two files, so count over all of them together. An empty folder still prints all four lines. Quote `"$dir"`: one folder has a space in its name.'],
      learn: 'You have a triage kit. Part of every incident is answering the same questions about new logs, and now one command does it.',
      par: 4, parTime: 1500,
      wrong: wrongBench('triage', 9), check: benched('triage') },
  ],
};
