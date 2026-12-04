import { pad2 } from '../../lib.js';

const LOGS = '/var/lib/training/logs';

function logFiles(code) {
  const pick = (arr, i) => arr[i % arr.length];
  const events = ['cron: daily jobs done', 'disk check ok', 'dhcp lease renewed', 'ntp: clock synced', 'user session opened',
    'backup completed', 'package cache cleaned', 'disk usage at 61%', 'service restarted: httpd', 'log rotated',
    'kernel: link up on eth0', 'ping to gateway: 2 ms'];
  const hide = 7 + (parseInt(code.slice(3, 5), 16) % 17);
  const files = [];
  for (let d = 1; d <= 24; d++) {
    const lines = [];
    for (let h = 0; h < 6; h++) {
      lines.push(`2026-03-${pad2(d)} ${pad2(2 + h * 4)}:00 ${pick(events, d * 7 + h * 5)}`);
      if (d === hide && h === 3) lines.push(`2026-03-${pad2(d)} 13:37 ACCESS CODE: ${code}`);
    }
    files.push({ path: `${LOGS}/day-${pad2(d)}.log`, text: lines.join('\n') + '\n', owner: 'root' });
  }
  return files;
}

export default {
  id: 'vault', title: 'Search the logs', icon: 'key', tier: 2, requires: ['power', 'make'],
  blurb: 'Search a directory of logs for one line and save what it holds.',
  skills: ['search a whole directory tree for a line'],
  setup: (code) => ({ files: logFiles(code) }),
  quests: [
    { id: 'logs', title: 'The logs',
      goal: `See what is inside \`${LOGS}\`.`, try: `ls ${LOGS}`,
      hints: ['Listing works on any directory, not just the one you are in: give it the full path.'],
      learn: 'Two dozen logs, one per day. Reading each one would take a while.',
      check: (s) => s.saw('day-01.log') && s.saw('day-24.log') },
    { id: 'hunt', title: 'The hunt',
      intro: 'One line in those logs holds the words ACCESS CODE.',
      goal: 'Find the line with the access code, searching every log at once.', try: `grep -r "ACCESS CODE" ${LOGS}`,
      hints: ['The search-inside-files command can search a whole directory with `-r`. Put words with spaces in quotes.'],
      learn: '`-r` means recursive: into every directory below. The line printed shows the file name and the code.',
      parTime: 90, check: (s, mem, run) => s.saw(run.code) },
    { id: 'answer', title: 'Report in',
      goal: 'Save the code you found into a file called `answer.txt` in your home.', try: 'echo "PASTE-THE-CODE" > ~/answer.txt',
      solve: (run) => `echo "${run.code}" > ~/answer.txt\n`,
      hints: ['Write it the same way you wrote `notes.txt`. `~/answer.txt` names the file in your home from anywhere. Uppercase matters.'],
      learn: 'Code accepted. You can now find, read and write anything you have permission for.',
      paths: ['~/answer.txt'], parTime: 60,
      check: (s, mem, run) => s.changed('~/answer.txt') && (s.files['~/answer.txt']?.text || '').toUpperCase().includes(run.code),
      nudge: (s) => s.files['~/answer.txt']?.text?.trim() ? '`answer.txt` does not hold the right code yet. Check the line the search printed, and look at what you saved.' : '' },
  ],
};
