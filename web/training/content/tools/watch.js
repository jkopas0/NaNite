import { setupWith, writeScript, runBench, benched, wrongBench, diceFor, toolsCase, makeLog, entries, isOffice, outsideIp, stamp } from './case.js';

export const LIVE = '/var/log/training/live.log';
const ALERTS = '~/alerts.log';
const CRONTAB = '/var/spool/cron/crontabs/user';
const FEED = 'live';                  // the feed's name among the services
const EVERY = 15;                     // seconds between new lines

const ALERT = `#!/bin/sh
log=$1
state=$2
seen=$(cat "$state" 2>/dev/null || echo 0)
total=$(wc -l < "$log")
head -n "$total" "$log" | tail -n +"$((seen + 1))" | grep 'Accepted password' | grep -v ' from 10\\.0\\.2\\.'
echo "$total" > "$state"`;

const alerts = (text) => entries(text).filter(e => e.ok && !isOffice(e.ip)).map(e => e.line);

// the live log as it starts, and the lines the feed adds to it, one by one
export function live(code) {
  const c = toolsCase(code), d = diceFor(code, 'live');
  const start = makeLog(d, { staff: ['alice', 'bob'], brutes: [{ ip: c.ip, n: 6, win: c.account, at: 22 * 3600 }], from: 21 * 3600, to: 23 * 3600, noise: 2 });
  const lines = [];
  const staff = [['alice', '10.0.2.10'], ['bob', '10.0.2.11'], ['carol', '10.0.2.12']];
  let ip = outsideIp(d);
  for (let i = 0; i < 240; i++) {
    const t = 23 * 3600 + 1800 + i * EVERY;
    const when = `${stamp(t % 86400, t >= 86400 ? 15 : 14)} training sshd[${d.int(1000, 9999)}]: `;
    const port = d.int(40000, 60000);
    const kind = i % 3;
    if (kind === 0) { ip = outsideIp(d); lines.push(when + `Failed password for root from ${ip} port ${port} ssh2`); }
    else if (kind === 1) { const [u, a] = d.pick(staff); lines.push(when + `Accepted password for ${u} from ${a} port ${port} ssh2`); }
    else lines.push(when + `Accepted password for ${d.pick(['root', 'backup', 'user'])} from ${ip} port ${port} ssh2`);
  }
  return { start, lines };
}

function cases(code) {
  const d = diceFor(code, 'watch');
  const log = makeLog(d, { brutes: [{ ip: outsideIp(d), n: 8, win: 'root' }, { ip: outsideIp(d), n: 12, win: 'backup' }] });
  const office = makeLog(d, { staff: ['alice', 'bob', 'carol'] });
  const all = log.split('\n').filter(Boolean);
  // a state in the middle: between the two break-ins
  const firstWin = all.findIndex(l => l.includes('Accepted password') && !l.includes(' from 10.0.2.'));
  const mid = firstWin + 1;
  const after = (k) => alerts(all.slice(k).join('\n')).join('\n') + '\n';
  return {
    new: [
      { args: ['live.log', 'state'], dir: { 'live.log': log }, out: after(0), show: ['state'], files: { state: `${all.length}\n` } },
      { args: ['live.log', 'state'], dir: { 'live.log': log, state: `${mid}\n` }, out: after(mid), show: ['state'], files: { state: `${all.length}\n` } },
      { args: ['live.log', 'state'], dir: { 'live.log': log, state: `${all.length}\n` }, out: '', show: ['state'], files: { state: `${all.length}\n` } },
      { args: ['office.log', 'state'], dir: { 'office.log': office }, out: '', show: ['state'], files: { state: `${office.split('\n').filter(Boolean).length}\n` } },
    ],
  };
}

export default {
  id: 'watch', title: 'On a schedule', icon: 'clock', tier: 4, requires: ['robust'],
  blurb: `The intruder is still trying. A watcher that runs every minute and reports only what is new.`,
  skills: ['remember state between runs in a file', 'read a file from a line on with tail -n +N', 'run a script every minute with cron'],
  setup: (code) => {
    const { start, lines } = live(code);
    return setupWith(code, 4, cases(code), [{ path: LIVE, owner: 0, mode: 0o644, text: start }],
      [{ kind: 'feed', port: FEED, path: LIVE, every: EVERY, lines }]);
  },
  quests: [
    { id: 'new', title: 'Only what is new',
      intro: `\`${LIVE}\` grows while you work: a new line every ${EVERY} seconds. A watcher should report each new login from outside the office once, not the whole log every time.`,
      goal: 'Write `~/bin/alert.sh LOG STATE`. STATE holds how many lines of LOG were read already (none if STATE does not exist). Print every line after those that is a successful login from outside the office, then write the new number of lines to STATE. Pass `bench new ~/bin/alert.sh`.',
      solve: () => [...writeScript('alert.sh', ALERT), ...runBench('new', 'alert.sh', 8)],
      hints: ['`tail -n +K FILE` prints FILE from line K on. `wc -l < FILE` counts its lines. `cat STATE 2>/dev/null || echo 0` reads the state, or 0 when there is none.',
        'The log can grow while the script runs. Count the lines first, then read only that many (`head -n`), so a line that arrives in between is neither lost nor reported twice.'],
      learn: 'A state file turns a script that sees everything into one that sees only what changed. Log shippers and backup tools work this way.',
      par: 4, parTime: 900,
      wrong: wrongBench('new', 8), check: benched('new') },
    { id: 'cron', title: 'Every minute',
      intro: '`cron` runs commands on a schedule. Each user has a crontab: `crontab -e` edits it, `crontab -l` shows it. A line `* * * * * COMMAND` runs COMMAND every minute. The `crond` daemon does the running; on this machine you start it yourself, as root.',
      goal: `Make cron run \`alert.sh\` on \`${LIVE}\` every minute, adding what it prints to \`${ALERTS}\`. Each outside login must end up in there exactly once, and the newest ones too.`,
      solve: () => [`echo "* * * * * $HOME/bin/alert.sh ${LIVE} $HOME/.alert.state >> $HOME/alerts.log" | crontab -\n`, { wait: 500 },
        'sudo crond\n', { wait: 150000 }],
      hints: ['`crontab -e` opens your crontab in vi; or pipe a line into `crontab -`. Use full paths: cron does not start in your home directory, and `~` may not mean what you expect there.',
        'Check `ps | grep crond`; if it is not running, `sudo crond` starts it. Use a state file of its own, such as `~/.alert.state`, that you did not use for testing, or remove the old one and `alerts.log` and start over.'],
      learn: 'Your watcher now runs by itself. `crond` checks every crontab once a minute; the five fields are minute, hour, day of month, month and day of week.',
      paths: [ALERTS, CRONTAB], par: 3, parTime: 900,
      check: (s, mem, run) => {
        const feed = s.svc(FEED);
        mem.from ??= feed.stage;                     // lines fed before this quest began
        if (!/alert\.sh/.test(s.files[CRONTAB]?.text || '')) return false;
        const { start, lines } = live(run.code);
        const want = alerts(start + lines.slice(0, feed.stage).join('\n') + '\n');
        const fresh = new Set(alerts(lines.slice(mem.from, feed.stage).join('\n') + '\n'));
        const got = (s.files[ALERTS]?.text || '').split('\n').map(l => l.trim()).filter(Boolean);
        mem.bad = got.some((l, i) => l !== want[i]);
        return !mem.bad && got.some(l => fresh.has(l));
      },
      nudge: (s, mem) => mem.bad ? '`alerts.log` has lines that are not outside logins, or some more than once. Remove it and the state file, and let cron start over.'
        : /alert\.sh/.test(s.files[CRONTAB]?.text || '') ? 'Your crontab is in place. Is `crond` running? New lines arrive every few seconds; give it a minute or two.' : '' },
  ],
};
