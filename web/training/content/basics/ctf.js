// The Part I finale: a flag split across the machine. Every answer comes
// from the machine itself; finaleCase() makes a new case for each run, and
// "Tooling up" and "After the breach" pick up the same case.
import { dice, rot13, noise, b64, pad2 } from '../../lib.js';

export const STASH = '/var/tmp/.m';
export const AUTHLOG = '/var/log/training/auth.log';
export const CONSOLE_PORT = 31337;

export function finaleCase(code) {
  const d = dice('finale:' + code);
  const { pick, int } = d;
  const p1 = `${pick(['quiet', 'amber', 'hollow', 'crimson', 'silent', 'frozen', 'gentle', 'rusty'])}_${pick(['lantern', 'harbor', 'signal', 'orbit', 'compass', 'beacon', 'meadow', 'circuit'])}_`;
  const p2 = d.hex(4);
  const ip = `203.0.113.${int(20, 240)}`;
  let decoy;
  do decoy = `198.51.100.${int(20, 240)}`; while (decoy === ip);
  const h = int(1, 4), m = int(0, 59), sec = int(0, 59);
  const time = `${pad2(h)}:${pad2(m)}`;
  return { ...d, p1, p2, flag: `FLAG{${p1}${p2}}`, ip, decoy, time, sec, account: 'backup' };
}

// ssh log lines: regular users, typos, a password guesser that never got in
// (the decoy), and one that did: many failures, then one success. `t` is
// seconds into the day; `stamp(t)` formats a line's time.
export function sshEvents(c, tIn, { from = 0, to = 86400, office = true } = {}) {
  const ev = [];
  const users = { alice: '10.0.2.10', bob: '10.0.2.11', carol: '10.0.2.12' };
  const at = () => c.int(from, to - 1);
  if (office) {
    for (const [who, ip] of Object.entries(users)) {
      for (let i = 0; i < 8; i++) {
        const t = at();
        if (c.r() < 0.25) ev.push({ t: t - c.int(5, 20), line: `Failed password for ${who} from ${ip} port ${c.int(40000, 60000)} ssh2` });
        ev.push({ t, line: `Accepted password for ${who} from ${ip} port ${c.int(40000, 60000)} ssh2` });
      }
    }
  }
  const guesses = ['root', 'admin', 'test', 'oracle', 'guest', 'ubuntu', 'pi', 'backup', 'user', 'ftp'];
  const brute = (ip, start, n) => {
    for (let i = 0; i < n; i++) {
      const name = c.pick(guesses);
      const invalid = !['root', 'backup', 'user'].includes(name);
      ev.push({ t: start + i * c.int(2, 9), line: `Failed password for ${invalid ? 'invalid user ' : ''}${name} from ${ip} port ${c.int(40000, 60000)} ssh2` });
    }
  };
  brute(c.decoy, c.int(from, to - 600), c.int(45, 60));
  brute(c.ip, tIn - 300, 30);
  ev.push({ t: tIn, line: `Accepted password for ${c.account} from ${c.ip} port ${c.int(40000, 60000)} ssh2` });
  for (let i = 0; i < 25; i++) ev.push({ t: at(), line: `Connection closed by ${c.pick(Object.values(users))} port ${c.int(40000, 60000)} [preauth]` });
  return ev;
}
const march14 = (t) => `Mar 14 ${[Math.floor(t / 3600), Math.floor(t / 60) % 60, t % 60].map(pad2).join(':')}`;
export function logText(c, ev, stamp = march14) {
  ev.sort((a, b) => a.t - b.t);
  return ev.map(e => `${stamp(e.t)} training sshd[${c.int(1000, 9999)}]: ${e.line}`).join('\n') + '\n';
}
export function authLog(c) {
  const [ih, im] = c.time.split(':').map(Number);
  const tIn = ih * 3600 + im * 60 + c.sec;
  // the office works, and the guesser that never got in tries, during the day
  return logText(c, sshEvents(c, tIn, { from: 7 * 3600, to: 23 * 3600 }));
}

// Binary noise with the second half buried in it as the only long run of text.
function payload(c) {
  const bytes = [];
  const text = (s) => { for (const ch of s) bytes.push(ch.charCodeAt(0)); bytes.push(0); };
  bytes.push(0x7f); text('ELF'); noise(c, 700, bytes);
  text('libc.so.6'); text('GLIBC_2.34'); noise(c, 500, bytes);
  text(`second half: ${c.p2}}`); noise(c, 800, bytes);
  return b64(Uint8Array.from(bytes));
}

function finaleFiles(c) {
  const owner = 1337;
  return [
    { path: `${STASH}/todo.txt`, owner, mode: 0o644, text:
`- flag split in two
- first half: in the user's cache, scrambled
- second half: answer the console (udp ${CONSOLE_PORT}, this machine) and it says where
- the answers are in ${AUTHLOG}
` },
    { path: `${STASH}/.ash_history`, owner, mode: 0o644, text:
`id
cd /var/tmp
mkdir .m
mkdir -p ~user/.cache/.m
tr 'A-Za-z' 'N-ZA-Mn-za-m' < half1 > ~user/.cache/.m/half1.txt
chmod 600 ~user/.cache/.m
rm half1
nc -u 127.0.0.1 ${CONSOLE_PORT}
` },
    { path: `${STASH}/payload.bin`, owner, mode: 0o644, b64: payload(c) },
    { path: STASH, owner, dir: true, mode: 0o755 },
    { path: AUTHLOG, owner: 0, mode: 0o644, text: authLog(c) },
    { path: '~/.cache/.m/half1.txt', owner: 'user', keep: true, text: rot13(`FLAG{${c.p1}`) + '\n' },
    { path: '~/.cache/.m/README', owner: 'user', keep: true, text: 'The first half of the flag is in half1.txt, scrambled.\nThe console has the rest.\n' },
    { path: '~/.cache/.m', owner: 'user', dir: true, keep: true, mode: 0o600 },
  ];
}
const finaleConsole = (c) => ({
  port: CONSOLE_PORT, title: 'TRAINING CONSOLE',
  intro: 'Answer the questions to learn where the second half is. Send one answer per line.',
  questions: [
    { ask: 'Q1: Which IP address guessed passwords and then logged in?', answer: c.ip },
    { ask: 'Q2: At what time (HH:MM) did it log in?', answer: c.time, match: 'hhmm' },
  ],
  done: `Both correct. The second half of the flag is in ${STASH}/payload.bin.\nIt is not a text file.`,
});
const nc = (...says) => [`nc -u 127.0.0.1 ${CONSOLE_PORT}\n`, { wait: 800 }, ...says.flatMap(x => [x + '\n', { wait: 800 }]), '\x03'];

export default {
  id: 'ctf', title: 'Capture the flag', icon: 'flag', tier: 2, requires: ['edit', 'run', 'vault', 'net'],
  blurb: 'The finale: use everything so far to find the two halves of a flag and join them.',
  skills: ['find files by owner', 'fix directory permissions', 'decode ROT13', 'question a UDP service', 'count and cross-check log lines', 'pull text out of a binary'],
  setup: (code) => { const c = finaleCase(code); return { files: finaleFiles(c), services: [finaleConsole(c)] }; },
  quests: [
    { id: 'ctf-find', title: 'Find by owner',
      intro: 'Some files on this machine belong to user number 1337, an account that does not exist here.',
      goal: 'Find every file on the system that belongs to user number 1337.', try: 'find / -user 1337 2>/dev/null',
      solve: () => ['find / -user 1337 2>/dev/null\n', { wait: 4000 }],
      hints: ['The tool that searches by name can also search by owner, and takes a user number. Searching all of `/` prints errors for places you may not look; `2>/dev/null` throws those away.'],
      learn: 'Searching by owner turned up a hidden directory, `/var/tmp/.m`. Looking for files an unknown account owns is a standard first step in an investigation.',
      par: 1, parTime: 150,
      check: (s) => s.block([/(^|[\s/])todo\.txt(\s|$)/, /(^|[\s/])payload\.bin(\s|$)/]) },
    { id: 'ctf-notes', title: 'Read the notes',
      goal: 'Read every text file in that directory, hidden files included.',
      try: `ls -la ${STASH} && cat ${STASH}/todo.txt ${STASH}/.ash_history`,
      hints: ['List the directory with hidden files showing, then print the text files. One of them is a shell history, like your own `~/.ash_history`. (Leave `payload.bin` for later: it is not text.)'],
      learn: 'A to-do list and a shell history: together they say what was done and where the rest is.',
      paths: [`${STASH}/todo.txt`, `${STASH}/.ash_history`], par: 3, parTime: 180,
      check: (s) => s.shown(`${STASH}/todo.txt`) && s.shown(`${STASH}/.ash_history`) },
    { id: 'ctf-perm', title: 'Locked directory',
      intro: 'The history shows the first half went into your own home, in `~/.cache/.m`, and that the directory\'s permissions were changed afterwards.',
      goal: 'Read the README inside `~/.cache/.m`.', try: 'chmod u+x ~/.cache/.m && cat ~/.cache/.m/README',
      hints: ['Look at the directory\'s own permissions with `ls -ld`. On a directory, `r` lets you list the names in it and `x` lets you open what is inside. You own it, so `chmod` works without sudo.'],
      learn: 'On a directory, `x` is what lets you reach the files inside; without it even readable files are out of reach. `chmod 600` took it away, `chmod u+x` gave it back.',
      paths: ['~/.cache/.m/README'], par: 3, parTime: 180,
      check: (s) => s.shown('~/.cache/.m/README') },
    { id: 'ctf-rot', title: 'Scrambled',
      goal: 'Unscramble `half1.txt` to get the first half of the flag.', try: 'tr \'A-Za-z\' \'N-ZA-Mn-za-m\' < ~/.cache/.m/half1.txt',
      hints: ['The shell history shows exactly how it was scrambled. That scramble, ROT13, undoes itself: run the same thing again.'],
      learn: 'ROT13 moves every letter 13 places along the alphabet, so doing it twice gives the original. It hides text from a glance, not from anyone who tries. CTF flags usually look like `FLAG{...}`.',
      par: 2, parTime: 150,
      check: (s, mem, run) => s.saw(`FLAG{${finaleCase(run.code).p1}`) },
    { id: 'ctf-console', title: 'The console',
      intro: `The to-do list mentions a console on UDP port ${CONSOLE_PORT} of this machine. UDP sets up no connection: you send a message and a reply may come back.`,
      goal: 'Talk to the console and find out what it wants.', try: `nc -u 127.0.0.1 ${CONSOLE_PORT}`,
      solve: () => nc('help'),
      hints: [`\`nc\` sends what you type to a network service and prints what comes back; \`-u\` makes it use UDP. Point it at this machine, \`127.0.0.1\`, and the port. Then type \`help\` and press Enter. Ctrl+C leaves \`nc\`.`],
      learn: 'The console asks two questions about the login log before it says where the rest of the flag is. Keep `nc` open, or start it again later: the console remembers your progress.',
      par: 1, parTime: 120,
      check: (s) => !!s.svc(CONSOLE_PORT).greeted },
    { id: 'ctf-ip', title: 'Who got in?',
      intro: `\`${AUTHLOG}\` holds every login attempt of one day, failed or not.`,
      goal: 'Find the address that guessed passwords and then logged in, and give it to the console.',
      try: `grep Failed ${AUTHLOG} | grep -o 'from [0-9.]*' | sort | uniq -c | sort -n; grep Accepted ${AUTHLOG}`,
      solve: (run) => nc(finaleCase(run.code).ip),
      hints: ['Lines say `Failed password` or `Accepted password`, then `from` and an address. Someone guessing passwords fails many times before one works. `grep -o \'from [0-9.]*\'` cuts out just the addresses, and `sort | uniq -c` counts them. Then check which of the busy addresses also got an Accepted line.'],
      learn: 'Counting failures per address finds password guessing; an Accepted line from one of those addresses means a guess worked. Not every busy address got in: one of them never did.',
      par: 4, parTime: 300,
      check: (s) => s.svc(CONSOLE_PORT).stage >= 1 },
    { id: 'ctf-time', title: 'When?',
      goal: 'Tell the console at what time (HH:MM) that address logged in.', try: `grep Accepted ${AUTHLOG} | grep 203.0.113.`,
      solve: (run) => nc(finaleCase(run.code).time),
      hints: ['Search the log for the successful login from the address you found. The time is near the start of the line.'],
      learn: 'Correct, and the console has pointed at `payload.bin`. Times in logs let investigators line up what happened, and in what order.',
      par: 2, parTime: 150,
      check: (s) => s.svc(CONSOLE_PORT).stage >= 2 },
    { id: 'ctf-strings', title: 'Needle in a binary',
      intro: '`payload.bin` is not a text file: printing it would fill the screen with junk.',
      goal: 'Pull the second half of the flag out of `payload.bin`.', try: `strings ${STASH}/payload.bin`,
      hints: ['`strings` prints only the runs of readable text inside any file.'],
      learn: '`strings` is how you peek into programs, memory dumps and other files that were never meant to be read.',
      par: 1, parTime: 120,
      check: (s, mem, run) => s.saw(`${finaleCase(run.code).p2}}`) },
    { id: 'ctf-flag', title: 'Capture the flag',
      goal: 'Put the whole flag, both halves joined, into a file called `flag.txt` in your home.', try: "echo 'FLAG{...}' > ~/flag.txt",
      solve: (run) => `echo '${finaleCase(run.code).flag}' > ~/flag.txt\n`,
      hints: ['The first half ends where the second begins: join them with nothing in between. Write the file the way you wrote `answer.txt`.'],
      learn: 'Flag captured. With nothing but the command line you found files by owner, read notes, fixed permissions, decoded text, questioned a network service, worked through a log and searched a binary.',
      paths: ['~/flag.txt'], par: 1, parTime: 120,
      check: (s, mem, run) => s.changed('~/flag.txt') && (s.files['~/flag.txt']?.text || '').includes(finaleCase(run.code).flag),
      nudge: (s) => s.files['~/flag.txt']?.text?.trim() ? '`flag.txt` does not hold the whole flag yet. It starts `FLAG{` and ends with `}`, with both halves in between.' : '' },
  ],
};
