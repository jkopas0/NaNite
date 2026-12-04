import { breachCase, backdoors, backupHome, CRONTAB, KEYS, APPROVED, BASELINE, STOCK_SUID, LEGIT_CRON } from './case.js';

const lines = (t) => (t || '').split('\n').map(l => l.trim()).filter(Boolean);
const SUID = 0o4000;

export default {
  id: 'persist', title: 'Ways back in', icon: 'door', tier: 3, requires: ['triage'],
  blurb: 'The intruder left three ways back in. Close each one without breaking what belongs.',
  skills: ['edit a root crontab', 'compare a file against an allow-list', 'hunt for setuid programs'],
  setup: (code, now) => ({ files: [...backdoors(breachCase(code, now)), ...backupHome()] }),
  quests: [
    { id: 'cron', title: 'A scheduled return',
      intro: 'Root\'s crontab says what the system runs on a timer. The intruder added a line to it.',
      goal: 'Remove the job the intruder added to root\'s crontab. Keep the other jobs.',
      try: 'sudo crontab -e',
      solve: (run) => `sudo sed -i '\\#${breachCase(run.code, run.now).suid}#d' ${CRONTAB}\n`,
      hints: ['`crontab -l` lists a user\'s jobs and `crontab -e` edits them in vi; for root\'s, put `sudo` in front. The odd one out calls a program you have not seen before.',
        '`dd` in vi deletes the line under the cursor. Or let `sed -i \'/word/d\' FILE` delete every line holding a word.'],
      learn: 'Cron runs whatever is in a crontab, as that crontab\'s owner. A line in root\'s is a way back in that survives reboots and password changes.',
      paths: [CRONTAB], par: 2,
      check: (s, mem, run) => {
        const t = s.files[CRONTAB]?.text;
        return t != null && !t.includes(breachCase(run.code, run.now).suid) && LEGIT_CRON.every(l => lines(t).includes(l));
      },
      nudge: (s) => s.files[CRONTAB] && !LEGIT_CRON.every(l => lines(s.files[CRONTAB].text).includes(l)) ? 'One of the jobs that belongs there is gone from the crontab. Put it back.' : '' },
    { id: 'keys', title: 'A key under the mat',
      intro: `Every line of \`${KEYS}\` is a key that may log in as backup without a password. \`${APPROVED}\` lists the keys that should.`,
      goal: 'Remove every key that is not on the approved list. Keep the approved ones.',
      try: `sudo sh -c 'grep -xFf ${APPROVED} ${KEYS} > /tmp/k && cat /tmp/k > ${KEYS}'`,
      hints: ['Two keys can carry the same name at the end of the line and still be different keys: compare whole lines, not names.',
        '`grep -xFf LIST FILE` prints the lines of FILE that appear, whole, in LIST. The file is not yours: write it back with sudo.'],
      learn: 'An extra key in `authorized_keys` keeps working after the password is changed. Comparing against a known-good list beats reading by eye: the rogue key was named like a real one.',
      paths: [KEYS], par: 2,
      check: (s, mem, run) => {
        const c = breachCase(run.code, run.now), have = lines(s.files[KEYS]?.text);
        return c.keep.every(k => have.includes(k)) && !have.includes(c.rogue) && have.every(k => c.approved.includes(k) || k.startsWith('#'));
      },
      nudge: (s, mem, run) => {
        const c = breachCase(run.code, run.now), have = lines(s.files[KEYS]?.text);
        return s.files[KEYS] && !c.keep.every(k => have.includes(k)) ? 'An approved key is missing now. The quest wants only the unapproved one gone.' : '';
      } },
    { id: 'suid', title: 'Root on a plate',
      intro: 'A program with the setuid bit runs as its owner, whoever starts it. Owned by root, it is a way to become root.',
      goal: `Find the setuid-root program that is not listed in \`${BASELINE}\`, and get rid of it.`,
      try: 'find / -perm -4000 -type f 2>/dev/null',
      solve: (run) => [`find / -perm -4000 -type f 2>/dev/null\n`, { wait: 4000 }, `sudo rm -f ${breachCase(run.code, run.now).suid}\n`],
      hints: ['`find` can test permissions: `-perm -4000` matches files with the setuid bit set.',
        'Compare what `find` prints with the baseline. Hidden names start with a dot.'],
      learn: 'A setuid copy of a shell is the oldest backdoor there is. `find / -perm -4000` against a baseline is a check worth running on any machine you look after.',
      par: 3, parTime: 150,
      paths: (run) => [...STOCK_SUID, breachCase(run.code, run.now).suid],
      check: (s, mem, run) => {
        const p = breachCase(run.code, run.now).suid;
        const f = s.files[p] ?? null, stock = STOCK_SUID.every(x => (s.files[x]?.mode ?? 0) & SUID);
        return stock && (!f || !(f.mode & SUID));
      },
      nudge: (s) => !STOCK_SUID.every(x => (s.files[x]?.mode ?? 0) & SUID) ? 'A program on the baseline lost its setuid bit. Only the one not on the list should go.' : '' },
  ],
};
