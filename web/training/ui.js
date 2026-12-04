// The panel's HTML, built only from the content and the engine's state.
// Every function takes the engine's view of things:
//   x = { c (content), st (saved state), run, lines, nudge, justDone, finished, flash,
//         done(id), open(ch), partOpen(p), quests(id), par(id), score: { total, cmds, secs } }
import { esc, rich, plural, clock } from './lib.js';
import { tierOf, rules } from './tiers.js';

const MAP_TOP = 38, MAP_ROW = 120, NODE_R = 23;
// an edge from below one node's label to just above the next node's circle;
// both control points sit halfway, so it never bends back on itself
const curve = (ax, y1, bx, y2) => { const ym = (y1 + y2) / 2; return `M${ax} ${y1} C${ax} ${ym} ${bx} ${ym} ${bx} ${y2}`; };
// The labels wrap as the browser decides, so once the panel is on screen the
// edges are moved to start under each label as drawn.
export function fitEdges(root) {
  for (const map of root.querySelectorAll('.t-map')) {
    for (const e of map.querySelectorAll('.t-edges path[data-a]')) {
      const a = map.querySelector(`.t-node[data-path="${e.dataset.a}"]`), b = map.querySelector(`.t-node[data-path="${e.dataset.b}"]`);
      if (!a?.offsetHeight || !b) continue;              // not laid out (hidden or folded): keep the estimate
      const y1 = parseFloat(a.style.top) - NODE_R + a.offsetHeight + 4;
      e.setAttribute('d', curve(parseFloat(a.style.left), y1, parseFloat(b.style.left), parseFloat(b.style.top) - NODE_R - 4));
    }
  }
}
const icon = (name) => `<svg class="i"><use href="#i-${name}"/></svg>`;
const usage = (cmds, secs) => `<span class="t-use" title="Commands typed and time taken">${plural(cmds, 'command')} · ${clock(secs)}</span>`;
export function pips(ch) {
  const t = tierOf(ch);
  return `<span class="t-pips" title="Difficulty: ${t.name}" aria-label="Difficulty: ${t.name}">${[1, 2, 3, 4, 5].map(n => `<i${n <= ch.tier ? ' class="on"' : ''}></i>`).join('')}</span>`;
}
const partNo = (x, p) => x.c.parts.indexOf(p) + 1;
const titles = (x, ids) => ids.map(r => x.c.byId(r).title).join(' and ');

// --- head, done card, foot --------------------------------------------------------
export function head(x) {
  const ch = x.st.track && x.c.byId(x.st.track);
  const total = x.c.chapters.length, n = x.c.chapters.filter(t => x.done(t.id)).length;
  const kicker = x.st.view === 'map' || !ch ? 'Training' : `Training · Part ${partNo(x, x.c.partOf(ch.id))}`;
  return `<div class="t-head">
      <div class="t-titles"><div class="t-kicker">${kicker}</div>
      <div class="t-ch">${x.st.view === 'map' || !ch ? 'Training map' : esc(ch.title)}</div></div>
      <span class="t-count" title="Chapters done">${n}/${total}</span>
      ${x.st.view !== 'map' ? `<button class="btn icon t-mapbtn" title="Back to the map" aria-label="Map">${icon('map')}</button>` : ''}
      <button class="btn icon t-fold" title="Show or hide" aria-label="Show or hide the panel">${icon('chev')}</button>
      <button class="btn icon t-close" title="Leave training (progress is kept)" aria-label="Leave training">${icon('x')}</button>
    </div>
    <div class="t-bar"><i style="width:${(n / total * 100).toFixed(1)}%"></i></div>`;
}
export function doneCard(x) {
  const fl = x.flash ? ' flash' : '';
  if (x.finished && x.st.view !== 'quest') {
    const f = x.finished;
    return `<div class="t-done${fl}">
      <div class="t-dhead"><b>✓ ${esc(x.c.byId(f.id).title)}</b><span class="t-pts">${f.score} pts</span></div>
      <div class="t-dmeta">${plural(f.cmds, 'command')} · ${clock(f.secs)}${f.helps ? ` · ${plural(f.helps, 'hint')} used (−${f.penalty})` : ''}${f.best ? ` · ${f.best}` : ''}</div>
      ${x.justDone ? `<p>${rich(x.justDone.learn)}</p>` : ''}</div>`;
  }
  if (x.justDone && x.st.view === 'quest') return `<div class="t-done${fl}"><div class="t-dhead"><b>✓ ${esc(x.justDone.title)}</b></div><p>${rich(x.justDone.learn)}</p></div>`;
  return '';
}
export const foot = (x) => `<div class="t-foot">${x.st.view === 'quest' ? '<button class="t-link t-restartrun">Restart this chapter</button>' : '<span></span>'}
      <button class="t-link t-restart">Start over</button></div>`;

// --- the map ------------------------------------------------------------------------
function partMap(x, p) {
  const h = MAP_TOP * 2 + (p.rows - 1) * MAP_ROW + 12;
  const pos = (t) => ({ x: t.x, y: MAP_TOP + t.row * MAP_ROW });
  let edges = '';
  for (const t of p.chapters) for (const r of t.requires) {
    const from = p.chapters.find(c => c.id === r);
    if (!from) continue;                            // another part's: said in the header
    const a = pos(from), b = pos(t);
    const cls = x.done(t.id) ? 'done' : x.done(r) ? 'open' : '';
    // a first guess at the label's height (fitEdges measures it): two lines for long titles, then the pips
    const below = NODE_R + (from.title.length > 12 ? 50 : 36);
    edges += `<path class="${cls}" data-a="${r}" data-b="${t.id}" d="${curve(a.x, a.y + below, b.x, b.y - NODE_R - 4)}" vector-effect="non-scaling-stroke"/>`;
  }
  const nodes = p.chapters.map((t) => {
    const n = t.quests.length, going = x.run?.path === t.id;
    const state = going ? 'active' : x.done(t.id) ? 'done' : x.open(t) ? 'open' : 'locked';
    const prog = going ? x.run.idx / n : x.done(t.id) ? 1 : 0;
    const r = x.st.paths[t.id];
    const tip = state === 'locked' ? `Locked: finish ${titles(x, t.requires.filter(q => !x.done(q)))} first`
      : going ? `Playing: quest ${x.run.idx + 1} of ${n}`
      : r ? `Best: ${r.score} points · replay it` : x.st.skipped.includes(t.id) ? 'Skipped · play it any time' : t.blurb;
    const full = `${tip} (${tierOf(t).name})`;
    const { x: left, y } = pos(t);
    const badge = x.done(t.id) ? '<i class="t-badge">✓</i>' : state === 'locked' ? `<i class="t-badge">${icon('lock')}</i>` : '';
    return `<button class="t-node ${state}" data-path="${t.id}" style="left:${left}%;top:${y}px;--p:${prog}"
      title="${esc(full)}" aria-label="${esc(t.title)}: ${esc(full)}"${state === 'locked' ? ' aria-disabled="true"' : ''}>
      <span class="t-ring">${icon('t-' + t.icon)}${badge}</span>
      <span class="t-nlabel">${esc(t.title)}</span>${pips(t)}</button>`;
  }).join('');
  return `<div class="t-map" style="height:${h}px">
    <svg class="t-edges" viewBox="0 0 100 ${h}" preserveAspectRatio="none" aria-hidden="true">${edges}</svg>${nodes}</div>`;
}

function partSection(x, p) {
  const n = p.chapters.filter(t => x.done(t.id)).length;
  const open = x.partOpen(p);
  const wait = p.requires.filter(r => !x.done(r));
  return `<section class="t-part${open ? '' : ' locked'}">
    <div class="t-phead"><span class="t-pno">Part ${partNo(x, p)}</span><b>${esc(p.title)}</b>
      <span class="t-pcount">${n === p.chapters.length ? '✓ ' : ''}${n}/${p.chapters.length}</span></div>
    <p class="t-pblurb">${esc(p.blurb)}</p>
    ${open ? '' : `<p class="t-plock">${icon('lock')} Opens when ${esc(titles(x, wait))} ${wait.length > 1 ? 'are' : 'is'} done.</p>`}
    ${partMap(x, p)}</section>`;
}

function skillsList(x) {
  return x.c.parts.map(p => `<h3>${esc(p.title)}</h3><ul class="t-skills">${
    p.chapters.flatMap(t => t.skills || []).map(s => `<li>${esc(s)}</li>`).join('')}</ul>`).join('');
}

export function mapView(x) {
  const all = x.c.chapters.every(t => x.done(t.id));
  const open = x.c.chapters.filter(t => x.open(t) && !x.done(t.id) && x.run?.path !== t.id);
  const anyDone = x.c.chapters.some(t => x.done(t.id));
  let h = '';
  if (all) {
    h += `<section class="t-quest t-final"><h2>Training complete</h2>
      <p class="t-story">Every chapter is done. Along the way you learned to:</p>${skillsList(x)}
      <p class="t-story">Chase a better score: open any chapter on the map and replay it. Every run is a new case.</p></section>`;
  } else if (!anyDone) {
    h += `<p class="t-intro">Each chapter on this map teaches a handful of commands and is played in one go, on a freshly started machine.
      Start at the top; where the road forks, choose the chapter you like. Some chapters open only when others are done,
      and later ones give less help. Already know the basics? Open a basics chapter and skip it.</p>`;
  } else {
    const newPart = x.c.parts.find(p => x.partOpen(p) && p.chapters.every(t => !x.done(t.id)) && p.requires.length);
    h += `<p class="t-intro">${newPart ? `Part ${partNo(x, newPart)}, <b>${esc(newPart.title)}</b>, is open. ` : ''}${open.length > 1 ? 'The road forks. Choose your next chapter.' : open.length ? 'Your next chapter is open.' : ''}
      Open any finished chapter to replay it.</p>`;
  }
  if (x.score.played) h += `<div class="t-score"><b>${x.score.total}</b> points · ${usage(x.score.cmds, x.score.secs)}</div>`;
  const going = x.run ? [x.c.byId(x.run.path)] : [];
  const choices = [...going, ...open];
  if (choices.length) {
    h += '<div class="t-choices">' + choices.map((t) => {
      const on = x.run?.path === t.id;
      return `<button class="t-choice" ${on ? 'data-resume="1"' : `data-start="${t.id}"`}>
        <span class="t-cicon">${icon('t-' + t.icon)}</span>
        <span class="t-ctext"><b>${esc(t.title)}</b><span>${on ? 'In progress: back to the quest.' : esc(t.blurb)}</span></span>
        <span class="t-cmeta">${on ? `${x.run.idx}/${t.quests.length}` : plural(t.quests.length, 'quest')}${pips(t)}</span></button>`;
    }).join('') + '</div>';
  }
  h += x.c.parts.map(p => partSection(x, p)).join('');
  return h;
}

// --- a chapter ----------------------------------------------------------------------
export function pathView(x) {
  const t = x.c.byId(x.st.track), qs = t.quests, r = x.st.paths[t.id], par = x.par(t.id), tier = tierOf(t);
  const going = x.run?.path === t.id, skipped = x.st.skipped.includes(t.id);
  const best = r ? `<div class="t-score">Best: <b>${r.score}</b> points · ${usage(r.cmds, r.secs)} · played ${r.plays}×</div>`
    : skipped ? '<div class="t-score">Skipped. Play it any time; it scores once you finish it.</div>' : '';
  return `<section class="t-path">
    <div class="t-step">${tier.name} ${pips(t)} · ${plural(qs.length, 'quest')} · par ${plural(par.cmds, 'command')} in ${clock(par.secs)}</div>
    <h2>${esc(t.title)}</h2><p class="t-story">${esc(t.blurb)}</p>
    ${best}
    <p class="t-intro">${esc(rules(t))} A run starts the training machine afresh, with only this chapter's files on it, and is scored when its last quest is done.</p>
    <div class="t-actions">
      ${going ? '<button class="btn primary" data-resume="1">Back to the quest</button>'
        : x.open(t) || x.done(t.id) ? `<button class="btn primary" data-start="${t.id}">${r || skipped ? 'Replay' : 'Start'}</button>` : ''}
      ${tier.skippable && !x.done(t.id) && x.open(t) ? '<button class="btn t-skippath">I know these: skip the chapter</button>' : ''}
    </div></section>
    <ol class="t-qlist">${qs.map((q, i) => {
      const state = going ? (i < x.run.idx ? 'ok' : i === x.run.idx ? 'now' : '') : '';
      return `<li class="${state}"><span class="t-qt">${esc(q.title)}</span></li>`;
    }).join('')}</ol>`;
}

// a whole script (several lines) is shown to read, not typed
const tryBox = (cmd) => cmd.includes('\n')
  ? `<pre class="t-script">${esc(cmd)}</pre>`
  : `<div class="t-try"><code>${esc(cmd)}</code><button class="btn t-type" title="Put this on the command line; you press Enter">Type it</button></div>`;
// hints and the answer, as the chapter's tier allows
function help(x, t, q) {
  const tier = tierOf(t), used = x.run.help[q.id] || { hints: 0, answer: false };
  const many = q.hints.length > 1;
  let h = '', next = '';
  q.hints.forEach((text, i) => {
    const name = many ? `Hint ${i + 1}` : 'Hint';
    if (i < tier.free) h += `<details class="t-hint"><summary>${name}</summary><p>${rich(text)}</p></details>`;
    else if (i < tier.free + used.hints) h += `<div class="t-hint t-paid"><b>${name}</b><p>${rich(text)}</p></div>`;
    else if (i === tier.free + used.hints) {
      const left = tier.unlock - x.run.qsecs;
      next = left > 0
        ? `<button class="btn t-mini" disabled data-unlock="${tier.unlock}">${name} opens in <span class="t-left">${clock(left)}</span></button>`
        : `<button class="btn t-mini t-hintbtn">${name} · −${tier.hintCost} points</button>`;
    }
  });
  if (tier.showTry || tier.answer === false || !q.try) return h + (next ? `<div class="t-helps">${next}</div>` : '');
  if (tier.answer === 0) return h + `<details class="t-hint t-answer"><summary>Show the answer</summary>${tryBox(q.try)}</details>`;
  if (used.answer) return h + `<div class="t-hint t-paid t-answer"><b>The answer</b>${tryBox(q.try)}</div>` + (next ? `<div class="t-helps">${next}</div>` : '');
  return h + `<div class="t-helps">${next}<button class="btn t-mini t-answerbtn">Show the answer · −${tier.answer} points</button></div>`;
}

export function questView(x) {
  const t = x.c.byId(x.run.path), qs = t.quests, par = x.par(t.id), tier = tierOf(t);
  if (x.run.state !== 'playing') {
    return `<section class="t-quest"><div class="t-step">${esc(t.title)}</div><h2>Preparing a fresh machine</h2>
      <p class="t-story">The training machine is restarting, so this run begins on a clean system with only this chapter's files on it.
      The first quest appears once it has logged in.</p></section>`;
  }
  const q = qs[x.run.idx];
  return `<section class="t-quest">
      <div class="t-step">Quest ${x.run.idx + 1} of ${qs.length} · ${tier.name} ${pips(t)}</div>
      <h2>${esc(q.title)}</h2>
      ${q.intro ? `<p class="t-story">${rich(q.intro)}</p>` : ''}
      <div class="t-goal"><span>Goal</span>${rich(q.goal)}</div>
      ${x.nudge ? `<p class="t-nudge">${rich(x.nudge)}</p>` : ''}
      ${tier.showTry ? tryBox(q.try) : ''}
      <div class="t-live" title="This run so far, against the chapter's par">
        <span>${icon('t-prompt')}<span class="t-live-cmds">${plural(x.run.cmds + x.lines.length, 'command')}</span></span>
        <span>${icon('clock')}<span class="t-live-time">${clock(x.run.secs)}</span></span>
        ${x.run.penalty ? `<span class="t-pen" title="Points the help used so far takes off the score">−${x.run.penalty}</span>` : ''}
        <span class="t-par">par ${par.cmds} · ${clock(par.secs)}</span>
      </div>
      ${help(x, t, q)}
    </section>
    <ol class="t-list">${qs.map((y, i) => `<li class="${i < x.run.idx ? 'ok' : i === x.run.idx ? 'now' : ''}">${esc(y.title)}</li>`).join('')}</ol>`;
}
