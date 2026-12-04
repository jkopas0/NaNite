import { setupWith, writeScript, runBench, benched, wrongBench, diceFor, mainLog, makeLog, entries, failCounts, outsideIp, AUTHLOG } from './case.js';

const TOCSV = `#!/bin/sh
log=\${1:-${AUTHLOG}}
echo "time,ip,user,result"
awk '/ (Failed|Accepted) password for / {
  r = ($6 == "Accepted") ? "accepted" : "failed"
  u = $9
  if (u == "invalid") u = $11
  for (i = 1; i <= NF; i++) if ($i == "from") ip = $(i + 1)
  print $3 "," ip "," u "," r
}' "$log"`;

const TOP = `#!/bin/sh
n=$1
log=\${2:-${AUTHLOG}}
grep "Failed password" "$log" | grep -o 'from [0-9.]*' | awk '{print $2}' | sort | uniq -c | sort -rn | head -n "$n"`;

const csv = (text) => 'time,ip,user,result\n' + entries(text).filter(e => !e.other)
  .map(e => `${e.time},${e.ip},${e.user},${e.ok ? 'accepted' : 'failed'}`).join('\n') + '\n';
const top = (text, n) => failCounts(text).slice(0, n).map(([ip, k]) => `${k} ${ip}`).join('\n') + '\n';

// guessers with clearly different counts, so "the top N" has one answer
function ranked(d, k) {
  const ns = [], brutes = [];
  for (let i = 0; i < k; i++) {
    let n;
    do n = d.int(9, 40); while (ns.includes(n));
    ns.push(n);
    brutes.push({ ip: outsideIp(d), n, win: i === 0 ? 'backup' : undefined });
  }
  return brutes;
}

function cases(code) {
  const d = diceFor(code, 'parse');
  const main = mainLog(code);
  const mixed = makeLog(d, { brutes: ranked(d, 3) });
  const wide = makeLog(d, { brutes: ranked(d, 5), staff: ['alice'] });
  const calm = makeLog(d, { staff: ['alice', 'carol'], noise: 4 }).split('\n').filter(l => !l.includes('Failed')).join('\n');
  const f = (text, file = 'auth.log') => ({ args: [file], dir: { [file]: text }, out: csv(text) });
  const t = (n, text, file = 'auth.log') => ({ args: [String(n), file], dir: { [file]: text }, out: top(text, n) });
  return {
    csv: [{ args: [], out: csv(main) }, f(mixed), f('')],
    top: [{ args: ['2'], out: top(main, 2) }, t(3, mixed), t(1, wide), t(4, wide), t(2, calm)],
  };
}

export default {
  id: 'parse', title: 'awk and sed', icon: 'funnel', tier: 4, requires: ['loops'],
  blurb: 'Turn raw log lines into data a spreadsheet, or another script, can use.',
  skills: ['split lines into fields with awk', 'reshape text into CSV', 'rank with sort | uniq -c | sort -rn'],
  setup: (code) => setupWith(code, 4, cases(code)),
  quests: [
    { id: 'csv', title: 'To CSV',
      intro: '`awk` splits every line into fields, `$1`, `$2`, ..., at spaces, and runs a small program on each line. `NF` is the number of fields.',
      goal: `Write \`~/bin/tocsv.sh [LOG]\`: print the header \`time,ip,user,result\`, then one line per login attempt, like \`02:13:07,203.0.113.9,root,failed\`. For an invalid user, the user is the name that was tried. Other lines are left out. Pass \`bench csv ~/bin/tocsv.sh\`.`,
      solve: () => [...writeScript('tocsv.sh', TOCSV), ...runBench('csv', 'tocsv.sh', 6)],
      hints: ['`awk \'/Failed|Accepted/ { print $3 }\' LOG` prints the time of every attempt. Count the fields of both kinds of line to see where the user and the address are.',
        'With `invalid user` the line has two more words, so the fields after it move along. An `if` in awk (or looking for the word `from` with a loop over the fields) handles both.'],
      learn: 'awk is a whole language for text that comes in columns. `awk -F,` splits at commas instead, so the CSV you made can be read the same way.',
      par: 4, parTime: 900,
      wrong: wrongBench('csv', 6), check: benched('csv') },
    { id: 'top', title: 'Top talkers',
      goal: 'Write `~/bin/top.sh N [LOG]`: print the N addresses with the most failed attempts, as `COUNT ADDRESS`, the most first. Pass `bench top ~/bin/top.sh`.',
      solve: () => [...writeScript('top.sh', TOP), ...runBench('top', 'top.sh', 9)],
      hints: ['Get one address per failed attempt, then `sort | uniq -c` counts each, and `sort -rn` puts the biggest count first. `head -n N` keeps N lines.'],
      learn: '`sort | uniq -c | sort -rn | head` is the classic "top N" pipeline. You will use it on every kind of log.',
      par: 3, parTime: 600,
      wrong: wrongBench('top', 9), check: benched('top') },
  ],
};
