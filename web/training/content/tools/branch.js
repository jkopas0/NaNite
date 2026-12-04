import { setupWith, writeScript, runBench, benched, wrongBench, diceFor, toolsCase, mainLog, makeLog, entries, outsideIp, AUTHLOG } from './case.js';

const WHERE = `#!/bin/sh
a=\${1:-}
case $a in
  ''|*[!0-9.]*|*..*|.*|*.) echo invalid; exit 2 ;;
esac
IFS=. read -r o1 o2 o3 o4 rest <<EOF
$a
EOF
if [ -z "$o4" ] || [ -n "$rest" ]; then echo invalid; exit 2; fi
for o in "$o1" "$o2" "$o3" "$o4"; do
  if [ \${#o} -gt 3 ] || [ "$o" -gt 255 ]; then echo invalid; exit 2; fi
done
case $a in
  10.0.2.*) echo office ;;
  *) echo outside; exit 1 ;;
esac`;

const SEEN = `#!/bin/sh
u=$1
log=\${2:-${AUTHLOG}}
if grep -q "Accepted password for $u from" "$log"; then
  echo "logged in"
elif grep -Eq "Failed password for (invalid user )?$u from" "$log"; then
  echo failed
else
  echo never
fi`;

// office, outside or invalid, as where.sh should say
function where(a) {
  const o = a.split('.');
  if (o.length !== 4 || !o.every(x => /^\d{1,3}$/.test(x) && +x <= 255)) return ['invalid', 2];
  return a.startsWith('10.0.2.') ? ['office', 0] : ['outside', 1];
}
function seen(text, u) {
  const es = entries(text).filter(e => !e.other && e.user === u);
  return es.some(e => e.ok) ? 'logged in' : es.length ? 'failed' : 'never';
}

function cases(code) {
  const c = toolsCase(code), d = diceFor(code, 'branch');
  const main = mainLog(code);
  const w = (a) => { const [out, exit] = where(a); return { args: [a], out: out + '\n', exit }; };
  // bobby logs in; bob only gets his password wrong
  const office = makeLog(d, { staff: ['alice', 'bobby'], brutes: [{ ip: outsideIp(d), n: 4, users: ['bob'] }] });
  const s = (u, text, file) => ({ args: file ? [u, file] : [u], dir: file ? { [file]: text } : undefined, out: seen(text, u) + '\n' });
  return {
    where: [w(c.ip), w('10.0.2.11'), w(`10.0.${d.pick([20, 21, 25])}.${d.int(2, 99)}`), w(`10.0.2.${d.int(256, 299)}`),
      w('localhost'), w('1.2.3'), w('1.2.3.4.5'), { args: [], out: 'invalid\n', exit: 2 }],
    seen: [s(c.account, main), s('carol', main), s('nobody', main), s('bob', office, 'auth.log'), s('bobby', office, 'auth.log')],
  };
}

export default {
  id: 'branch', title: 'Decisions', icon: 'branch', tier: 3, requires: ['args'],
  blurb: 'Scripts that look before they act: if, case and exit statuses.',
  skills: ['branch with if, elif and else', 'match patterns with case', 'test with grep -q'],
  setup: (code) => setupWith(code, 3, cases(code)),
  quests: [
    { id: 'where', title: 'Inside or out?',
      intro: 'The office network is `10.0.2.x`. Everything else came from outside.',
      goal: 'Write `~/bin/where.sh ADDRESS`: print `office` (exit 0) for an office address, `outside` (exit 1) for any other valid IPv4 address, and `invalid` (exit 2) for anything else, or nothing. Pass `bench where ~/bin/where.sh`.',
      try: WHERE,
      solve: () => [...writeScript('where.sh', WHERE), ...runBench('where', 'where.sh', 13)],
      hints: ['`case $a in 10.0.2.*) ... ;; *) ... ;; esac` matches patterns like file names do. Mind that `10.0.20.5` is not in the office.',
        'A valid address is four numbers from 0 to 255 joined by dots. `IFS=. read -r a b c d rest` splits a line at the dots; `[ "$a" -gt 255 ]` compares numbers. Patterns such as `*[!0-9.]*` catch anything that is not a digit or a dot.'],
      learn: '`case` is the shell\'s pattern matcher: `*` any text, `?` one character, `[!0-9]` anything but a digit. Exit statuses let another script ask `if where.sh "$ip"; then ...`.',
      par: 4, parTime: 600,
      wrong: wrongBench('where', 13), check: benched('where') },
    { id: 'seen', title: 'Seen before?',
      goal: `Write \`~/bin/seen.sh USER [LOG]\`: print \`logged in\` if USER ever logged in, \`failed\` if USER only had failed attempts (as a valid or an invalid user), and \`never\` otherwise. LOG defaults to \`${AUTHLOG}\`. Pass \`bench seen ~/bin/seen.sh\`.`,
      try: SEEN,
      solve: () => [...writeScript('seen.sh', SEEN), ...runBench('seen', 'seen.sh', 9)],
      hints: ['`if grep -q PATTERN FILE; then ... elif ...; else ...; fi`: `-q` prints nothing and only sets the exit status.',
        'Searching for just `bob` also finds `bobby`. Match the user the way the log writes it: `for bob from`.'],
      learn: '`if` runs a command and looks at its exit status, nothing more: `[ ... ]` is just one such command, `grep -q` another.',
      par: 3, parTime: 420,
      wrong: wrongBench('seen', 9), check: benched('seen') },
  ],
};
