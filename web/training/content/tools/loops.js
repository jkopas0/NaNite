import { setupWith, writeScript, runBench, benched, wrongBench, diceFor, toolsCase, mainLog, makeLog, entries, outsideIp, AUTHLOG } from './case.js';

const TALLY = `#!/bin/sh
log=\${1:-${AUTHLOG}}
a=0
f=0
o=0
while IFS= read -r line || [ -n "$line" ]; do
  case $line in
    *"Accepted password for "*) a=$((a + 1)) ;;
    *"Failed password for "*) f=$((f + 1)) ;;
    *) o=$((o + 1)) ;;
  esac
done < "$log"
echo "accepted $a"
echo "failed $f"
echo "other $o"`;

const LASTSEEN = `#!/bin/sh
log=\${2:-${AUTHLOG}}
for u in $(cut -d: -f1 "$1"); do
  t=$(grep "Accepted password for $u from" "$log" | tail -n 1 | awk '{print $3}')
  echo "$u \${t:-never}"
done`;

const tally = (text) => {
  const es = entries(text);
  return `accepted ${es.filter(e => e.ok).length}\nfailed ${es.filter(e => !e.other && !e.ok).length}\nother ${es.filter(e => e.other).length}\n`;
};
const lastseen = (passwd, text) => passwd.split('\n').filter(Boolean).map((l) => {
  const u = l.split(':')[0];
  const last = entries(text).filter(e => e.ok && e.user === u).pop();
  return `${u} ${last ? last.time : 'never'}`;
}).join('\n') + '\n';
const passwd = (names) => names.map((n, i) => `${n}:x:${1001 + i}:50:${n}:/home/${n}:/bin/sh`).join('\n') + '\n';

function cases(code) {
  const c = toolsCase(code), d = diceFor(code, 'loops');
  const main = mainLog(code);
  const busy = makeLog(d, { brutes: [{ ip: outsideIp(d), n: d.int(8, 20), win: 'root' }] });
  // a last line without its newline, and odd lines a careless read would mangle
  const ragged = makeLog(d, { staff: ['carol'], noise: 2 }).trimEnd() + '\n  kernel: odd \\ line with a backslash\n' +
    makeLog(d, { staff: ['alice'], noise: 0 }).trimEnd();
  const quiet = makeLog(d, { staff: ['alice', 'bobby'], brutes: [{ ip: outsideIp(d), n: 3, users: ['bob'] }] });
  const t = (text, file = 'auth.log') => ({ args: [file], dir: { [file]: text }, out: tally(text) });
  const pw = passwd(['alice', 'bob', 'carol', c.account, 'nobody']);
  return {
    tally: [{ args: [], out: tally(main) }, t(busy), t(''), t(ragged)],
    lastseen: [
      { args: ['passwd'], dir: { passwd: pw }, out: lastseen(pw, main) },
      { args: ['passwd', 'auth.log'], dir: { passwd: pw, 'auth.log': busy }, out: lastseen(pw, busy) },
      { args: ['users', 'auth.log'], dir: { users: passwd(['bob', 'bobby', 'root']), 'auth.log': quiet + busy }, out: lastseen(passwd(['bob', 'bobby', 'root']), quiet + busy) },
    ],
  };
}

export default {
  id: 'loops', title: 'Every line', icon: 'loop', tier: 3, requires: ['args'],
  blurb: 'Do something for every line of a log and every account on a list.',
  skills: ['read a file line by line with while read', 'count with $(( ))', 'loop over a list with for'],
  setup: (code) => setupWith(code, 3, cases(code)),
  quests: [
    { id: 'tally', title: 'Keep count',
      intro: '`while IFS= read -r line; do ...; done < FILE` runs once for every line of FILE, with the line in `$line`. `$((a + 1))` does arithmetic.',
      goal: `Write \`~/bin/tally.sh [LOG]\` that reads the log line by line and prints three lines: \`accepted N\`, \`failed N\` and \`other N\`. LOG defaults to \`${AUTHLOG}\`. Pass \`bench tally ~/bin/tally.sh\`.`,
      try: TALLY,
      solve: () => [...writeScript('tally.sh', TALLY), ...runBench('tally', 'tally.sh', 8)],
      hints: ['Inside the loop, `case $line in *"Accepted password"*) a=$((a + 1)) ;; ... esac` sorts each line into one of the counters.',
        'One case has a last line with no newline after it: `read` returns false on it, so the loop ends without counting it. `while IFS= read -r line || [ -n "$line" ]` still runs the body for it. `-r` keeps backslashes as they are.'],
      learn: '`while read` is how a script walks through text. `IFS=` keeps spaces at the ends of lines, `-r` keeps backslashes, and `|| [ -n "$line" ]` catches a last line without a newline.',
      par: 4, parTime: 600,
      wrong: wrongBench('tally', 8), check: benched('tally') },
    { id: 'lastseen', title: 'Roll call',
      goal: `Write \`~/bin/lastseen.sh USERS [LOG]\`. USERS is a file in \`/etc/passwd\` format. For each account in it, in order, print \`NAME HH:MM:SS\` with the time of its last successful login, or \`NAME never\`. Pass \`bench lastseen ~/bin/lastseen.sh\`.`,
      try: LASTSEEN,
      solve: () => [...writeScript('lastseen.sh', LASTSEEN), ...runBench('lastseen', 'lastseen.sh', 7)],
      hints: ['`cut -d: -f1 FILE` lists the account names; `for u in $(...); do ...; done` walks through them.',
        'For each account, `grep` its Accepted lines, keep the last with `tail -n 1` and cut out the time (`awk \'{print $3}\'`). `${t:-never}` prints `never` when nothing was found. Remember that `bob` is not `bobby`.'],
      learn: '`for x in $(command)` loops over the words a command prints. That is fine for names without spaces; for whole lines, use `while read`.',
      par: 4, parTime: 600,
      wrong: wrongBench('lastseen', 7), check: benched('lastseen') },
  ],
};
