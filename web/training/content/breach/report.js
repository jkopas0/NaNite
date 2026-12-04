// The capstone of "After the breach": every piece of evidence at once, on a new case, and
// one goal. It is checked field by field; the nudge says how many are right.
import { breachCase, authLog, backdoors, backupHome, exfil, relay, AUTHLOG, KNOCK_RANGE } from './case.js';

const OUT = '~/report.txt';
const FIELDS = ['ip', 'login', 'suid', 'port', 'token', 'passphrase'];
const want = (c) => ({ ip: c.ip, login: c.loginHHMM, suid: c.suid, port: String(c.port), token: c.token.toLowerCase(), passphrase: c.passphrase });
function fields(text) {
  const out = {};
  for (const l of (text || '').split('\n')) {
    const m = l.match(/^\s*([a-z]+)\s*[=:]\s*(.*?)\s*$/i);
    if (m) out[m[1].toLowerCase()] = m[2].toLowerCase();
  }
  return out;
}
function right(text, c) {
  const got = fields(text), w = want(c);
  return FIELDS.filter(f => f === 'login' ? (got.login || '').slice(0, 5) === w.login : got[f] === w[f]).length;
}

export default {
  id: 'report', title: 'Incident report', icon: 'report', tier: 5, requires: ['unwrap', 'knock'],
  blurb: 'A fresh case with all the evidence at once, and one goal: write the report.',
  skills: ['run a whole investigation on your own'],
  setup: async (code, now) => {
    const c = breachCase(code, now), r = await relay(c);
    return {
      files: [
        { path: AUTHLOG, owner: 0, mode: 0o644, mtime: -300, text: authLog(c, Math.floor(now / 1000)) },
        ...backdoors(c), await exfil(c), ...r.files, ...backupHome(),
      ],
      services: [r.service],
    };
  },
  quests: [
    { id: 'write', title: 'The report',
      intro: `Someone broke into this machine today and left a way back in, a relay on a UDP port between ${KNOCK_RANGE[0]} and ${KNOCK_RANGE[1]}, and a packed archive. Start from \`${AUTHLOG}\`.`,
      goal: `Write \`${OUT}\` with six lines: \`ip=\` the intruder's address, \`login=\` when it logged in (HH:MM), \`suid=\` the setuid program it left, \`port=\` the relay's port, \`token=\` the relay's session token, \`passphrase=\` the vault passphrase from the archive.`,
      try: `printf 'ip=...\\nlogin=...\\nsuid=...\\nport=...\\ntoken=...\\npassphrase=...\\n' > ${OUT}`,
      solve: async (run) => {
        const c = breachCase(run.code, run.now), w = want(c);
        return [`printf '${FIELDS.map(f => `${f}=${f === 'token' ? c.token : w[f]}`).join('\\n')}\\n' > ${OUT}\n`];
      },
      hints: ['Everything here was done in the chapters before: the log for the address and time, a permission search for the program, a scan for the port, a checksum for the token, and the layers for the passphrase.',
        'Work through it one line at a time and append each answer as you find it: `echo ip=... >> ~/report.txt`.',
        'The relay asks for the SHA-1 of the node id in the backup account\'s cache. The archive is in the same directory.'],
      learn: 'Report filed. From one log you traced a login to a backdoor, a hidden service and stolen notes: an investigation end to end, with no one telling you which command to type.',
      paths: [OUT], par: 15, parTime: 1200,
      check: (s, mem, run) => s.changed(OUT) && right(s.files[OUT]?.text, breachCase(run.code, run.now)) === FIELDS.length,
      nudge: (s, mem, run) => {
        if (!s.files[OUT]?.text?.trim()) return '';
        return `${right(s.files[OUT].text, breachCase(run.code, run.now))} of ${FIELDS.length} lines are right so far.`;
      } },
  ],
};
