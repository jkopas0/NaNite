// Places one part's chapters on its map. A chapter's row is one below the
// lowest of the chapters it requires within the part (requirements from
// other parts don't count); chapters in a row are spread evenly across the
// width, ordered by where their requirements sit so edges cross less.
// Returns Map(id -> { row, x }) with x in percent.
export function layoutPart(chapters) {
  const ids = new Set(chapters.map(c => c.id));
  const row = new Map();
  const rowOf = (c) => {
    if (!row.has(c.id)) {
      row.set(c.id, 0);                          // guards against cycles (validation reports them)
      const inner = c.requires.filter(r => ids.has(r)).map(r => rowOf(chapters.find(x => x.id === r)));
      row.set(c.id, inner.length ? Math.max(...inner) + 1 : 0);
    }
    return row.get(c.id);
  };
  chapters.forEach(rowOf);
  const pos = new Map();
  const rows = Math.max(0, ...row.values()) + 1;
  for (let r = 0; r < rows; r++) {
    const these = chapters.filter(c => row.get(c.id) === r);
    const pull = (c) => {
      const xs = c.requires.filter(x => pos.has(x)).map(x => pos.get(x).x);
      return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 50;
    };
    // a stable sort: equal pulls keep the content's order
    these.map((c, i) => ({ c, i, p: pull(c) })).sort((a, b) => a.p - b.p || a.i - b.i).forEach(({ c }, i, all) => {
      const x = all.length === 1 ? 50 : all.length === 2 ? [30, 70][i] : 17 + i * (66 / (all.length - 1));
      pos.set(c.id, { row: r, x });
    });
  }
  return pos;
}
