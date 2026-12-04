import { breachCase, backupHome, relay, IDFILE, KNOCK_RANGE } from './case.js';

const OUT = '~/token.txt';
const [LO, HI] = KNOCK_RANGE;

export default {
  id: 'knock', title: 'Who\'s listening?', icon: 'radar', tier: 4, requires: ['persist'],
  blurb: 'The intruder\'s cron job reported to a relay. Find which port it listens on and get it to trust you.',
  skills: ['scan ports with a shell loop', 'checksum a file', 'talk to an unknown service'],
  setup: async (code, now) => {
    const r = await relay(breachCase(code, now));
    return { files: [...r.files, ...backupHome()], services: [r.service] };
  },
  quests: [
    { id: 'scan', title: 'Knock knock',
      intro: `Something on this machine answers on one UDP port between ${LO} and ${HI}. The others stay silent.`,
      goal: 'Find the port and get the service on it to say something.',
      try: `for p in $(seq ${LO} ${HI}); do echo $p; echo hi | nc -u -w1 127.0.0.1 $p; done`,
      solve: () => [`for p in $(seq ${LO} ${HI}); do echo hi | nc -u -w1 127.0.0.1 $p | sed "s/^/$p: /"; done\n`, { wait: 30000 }],
      hints: ['Trying a hundred ports by hand would take a while. The shell has loops: `for p in $(seq 1 5); do echo $p; done`.',
        '`echo hi | nc -u -w1 127.0.0.1 PORT` sends one line and waits a second for an answer. Print the port number too, so you know which one answered.'],
      learn: 'A loop and `nc` make a port scanner. UDP gives no "connection refused" you can rely on, so a scan is about who answers, not who accepts.',
      par: 2, parTime: 300,
      check: (s, mem, run) => s.svc(breachCase(run.code, run.now).port).greeted },
    { id: 'proof', title: 'Proof',
      goal: `Give the relay what it asks for, and save the session token it hands out in \`${OUT}\`.`,
      try: `sha1sum ${IDFILE}; nc -u 127.0.0.1 PORT`,
      solve: async (run) => {
        const c = breachCase(run.code, run.now), r = await relay(c);
        return [`nc -u 127.0.0.1 ${c.port}\n`, { wait: 800 }, r.service.questions[0].answer + '\n', { wait: 800 }, '\x03', `echo ${c.token} > ~/token.txt\n`];
      },
      hints: ['`sha1sum FILE` prints the checksum, then the name. Send only the checksum.',
        'Keep `nc` open to see the answer to what you send. Copy the token from the reply into the file.'],
      learn: 'The relay trusted anyone who could read the node id. A checksum proves you have a file; it proves nothing about who you are.',
      paths: [OUT], par: 3, parTime: 240,
      check: (s, mem, run) => {
        const c = breachCase(run.code, run.now);
        return s.svc(c.port).done && (s.files[OUT]?.text || '').toUpperCase().includes(c.token);
      },
      nudge: (s, mem, run) => {
        const c = breachCase(run.code, run.now);
        return s.svc(c.port).done && s.files[OUT]?.text?.trim() ? '`token.txt` does not hold the token yet.' : '';
      } },
  ],
};
