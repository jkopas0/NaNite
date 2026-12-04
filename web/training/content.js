// Turns the parts and chapter modules in content/ into what the engine
// uses: checked, laid out and indexed. A chapter that fails a check is left
// out (with everything that requires it) and reported, rather than breaking
// the whole panel.
import { ICONS } from './icons.js';
import { TIERS } from './tiers.js';
import { layoutPart } from './layout.js';

function problems(ch, known) {
  const p = [];
  if (!/^[a-z][\w-]*$/.test(ch.id || '')) p.push('bad id');
  if (!ch.title) p.push('no title');
  if (!ICONS[ch.icon]) p.push(`unknown icon "${ch.icon}"`);
  if (!TIERS[ch.tier]) p.push(`unknown tier ${ch.tier}`);
  if (!Array.isArray(ch.requires)) p.push('requires is not a list');
  else for (const r of ch.requires) if (!known.has(r)) p.push(`requires unknown chapter "${r}"`);
  if (!ch.quests?.length) p.push('no quests');
  const qids = new Set();
  for (const q of ch.quests || []) {
    if (!q.id || qids.has(q.id)) p.push(`quest id "${q.id}" missing or repeated`);
    qids.add(q.id);
    if (!q.title || !q.goal) p.push(`quest ${q.id}: no title or goal`);
    if (typeof q.check !== 'function') p.push(`quest ${q.id}: no check`);
    if (!Array.isArray(q.hints) || !q.hints.length) p.push(`quest ${q.id}: no hints`);
  }
  return p;
}

export function buildContent(rawParts) {
  const errors = [];
  const all = rawParts.flatMap(p => p.chapters.map(ch => ({ ...ch, part: p.id })));
  const seen = new Set();
  let ok = all.filter((ch) => {
    if (seen.has(ch.id)) { errors.push(`${ch.id}: repeated chapter id`); return false; }
    seen.add(ch.id);
    return true;
  });
  // drop broken chapters, then anything left requiring a dropped one, until stable
  for (let changed = true; changed;) {
    const ids = new Set(ok.map(c => c.id));
    const next = ok.filter((ch) => {
      const p = problems(ch, ids);
      if (p.length) errors.push(`${ch.id}: ${p.join('; ')}`);
      return !p.length;
    });
    changed = next.length !== ok.length;
    ok = next;
  }
  // cycles: a chapter that can never open
  const byId = new Map(ok.map(c => [c.id, c]));
  const reach = (id, seen = new Set()) => {
    if (seen.has(id)) return true;
    seen.add(id);
    return byId.get(id).requires.some(r => reach(r, new Set(seen)));
  };
  for (const c of ok) if (reach(c.id)) errors.push(`${c.id}: requires itself`);
  ok = ok.filter(c => !errors.some(e => e.startsWith(`${c.id}: requires itself`)));
  for (const e of errors) console.error(`training content: ${e}`);

  const chapters = ok.map(c => ({ ...c, quests: c.quests.map(q => ({ ...q, ch: c.id })) }));
  const index = new Map(chapters.map(c => [c.id, c]));
  const parts = rawParts.map((p) => {
    const chs = chapters.filter(c => c.part === p.id);
    const pos = layoutPart(chs);
    for (const c of chs) Object.assign(c, pos.get(c.id));
    // what a part waits for: requirements its chapters have outside it
    const outside = [...new Set(chs.flatMap(c => c.requires).filter(r => index.get(r)?.part !== p.id))];
    return { ...p, chapters: chs, requires: outside, rows: Math.max(0, ...chs.map(c => c.row)) + 1 };
  }).filter(p => p.chapters.length);
  return { parts, chapters, errors, byId: (id) => index.get(id), partOf: (id) => parts.find(p => p.id === index.get(id)?.part) };
}
