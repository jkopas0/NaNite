// What a quest check gets to judge by. Quests are judged by results: what the
// terminal showed (out), where the shell is (cwd) and what the files hold,
// compared with how things stood when the quest began (cwd0, f0). The
// commands typed (lines, ran) count toward the score, and serve only as a
// fallback in a few checks.
//   s = { out, saw(), line(), block(), shown(), created(), changed(), ran(), svc(),
//         cwd, cwd0, home, user, host, ip, procs, files, f0, lines }
//   probe: what host.probe() reported; screen: the terminal's lines since the
//   quest began; base: { cwd, files } at the start of the quest
import { PROMPT, commands } from './lib.js';

export function buildView(probe, { lines, screen, base }) {
  const cmds = commands(lines);
  // out: everything shown; blocks: the output of each command on its own
  const blocks = [[]];
  for (const l of screen) {
    if (PROMPT.test(l)) blocks.push([]);
    else blocks[blocks.length - 1].push(l.trimEnd());
  }
  const out = blocks.flat();
  const f0 = base.files;
  const has = (ls, m) => ls.some(l => typeof m === 'string' ? l.includes(m) : m.test(l));
  return { ...probe, lines, out, cwd0: base.cwd, f0,
    // one command's output shows all of `yes` and none of `no`
    block: (yes, no = []) => blocks.some(b => yes.every(m => has(b, m)) && !no.some(m => has(b, m))),
    ran: (name, re) => cmds.some(c => (c.name === name || c.name.endsWith('/' + name)) && (!re || re.test(c.args))),
    saw: (m) => has(out, m),
    line: (text) => !!text && out.some(l => l.trim() === text),
    // read: most of the file's lines appeared on screen, whatever printed them
    shown: (p, part = 0.6) => {
      const want = (probe.files[p]?.text || '').split('\n').map(l => l.trim()).filter(Boolean);
      const seen = new Set(out.map(l => l.trim()));
      return want.length > 0 && want.filter(l => seen.has(l)).length >= Math.ceil(want.length * part);
    },
    // made during this quest (a new file, or a new one in its place)
    created: (p) => !!probe.files[p] && (!f0[p] || f0[p].ino !== probe.files[p].ino),
    // made or modified during this quest
    changed: (p) => { const a = f0[p], b = probe.files[p]; return !!b && (!a || a.ino !== b.ino || a.mtime !== b.mtime || a.mode !== b.mode); },
    // a service's progress: { greeted, stage, done, passed: { TEST: true } (bench) }
    svc: (port) => ({ greeted: false, stage: 0, done: false, ...probe.services?.[port], passed: { ...probe.services?.[port]?.passed } }),
  };
}
// the files a quest looks at (paths may depend on the run's case)
export const questPaths = (q, run) => (typeof q.paths === 'function' ? q.paths(run) : q.paths) || [];
