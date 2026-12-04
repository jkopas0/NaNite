// Training mode: chapters of quests that teach the Linux command line,
// played on a machine of their own. The engine knows nothing about any
// chapter: what to plant, what to ask and how to judge it comes from the
// content (see content/index.js), and the panel is drawn from it (ui.js).
//
// Each quest is checked from outside the machine: the worker reports the
// learner's shell (working directory, home, which commands are running), the
// lines it appended to ~/.ash_history, the state of files the quest names and
// the progress of the chapter's services (see host.js). view.js turns that
// into what a quest's check(s, mem, run) judges by. A quest's optional
// chain(s, mem, run), asked when it is done, says the same work also did the
// next quest, which then counts as done too (with the first's chainLearn).
//
// Chapters form a map: a chapter opens once every chapter it `requires` is
// finished, and the learner picks which open chapter to take next. A run of
// a chapter starts on a freshly rebooted machine and is scored at the end.
import { newCode, newLines, clock, plural } from './lib.js';
import { buildView, questPaths } from './view.js';
import { tierOf } from './tiers.js';
import { installIcons } from './icons.js';
import * as ui from './ui.js';

const KEY = 'nanite-training-v4';

// --- scoring -----------------------------------------------------------------------
// A chapter is scored once, when a run of it is finished, against the sum of
// its quests' pars: up to 50 points for commands (falling to nothing at three
// times par) and up to 50 for time (full within par, nothing at four times
// par), less what the paid help cost. Skipped chapters score nothing.
export function scoring(content) {
  const parOfQuest = (q) => ({ cmds: q.par || 1, secs: q.parTime || tierOf(content.byId(q.ch)).parTime });
  const par = (id) => content.byId(id).quests.reduce((p, q) => {
    const x = parOfQuest(q);
    return { cmds: p.cmds + x.cmds, secs: p.secs + x.secs };
  }, { cmds: 0, secs: 0 });
  const score = (id, cmds, secs, penalty = 0) => {
    const p = par(id);
    const c = Math.max(0, Math.round(50 * (1 - Math.max(0, cmds - p.cmds) / (2 * p.cmds))));
    const t = secs <= p.secs ? 50 : Math.max(0, Math.round(50 * (1 - (secs - p.secs) / (3 * p.secs))));
    return Math.max(0, c + t - penalty);
  };
  return { par, score };
}

// --- the panel ---------------------------------------------------------------------
// api: { show(on), reset(), probe(paths) -> Promise, plant(files), services(list),
//        mark(), screen(), send(text), focus(), toast(text, kind) }
// The quests run on their own machine; show(on) puts it (or the main one) on
// screen and reset() reboots it, which every run of a chapter starts with.
export function createCampaign(panel, toggle, api, content) {
  installIcons(document);
  const C = content, { par, score } = scoring(content);
  let st = load();
  // The chapter being played: { path, code, now, idx, cmds, secs, qsecs, help, penalty, state }.
  // state goes 'resetting' (machine rebooting) -> 'booting' (waiting for the
  // login) -> 'planting' -> 'playing'. code is new for every run, so replays are new cases.
  let run = null;
  // the quest in progress: what was typed since it began, and its scratch space
  let lines = [], mem = {}, nudge = '';
  let prevHist = null, busy = false, justDone = null, finished = null, timer = null, lastTick = 0, expectReset = false;

  function load() {
    try {
      const s = JSON.parse(localStorage.getItem(KEY));
      if (s && s.paths && Array.isArray(s.skipped)) {
        // forget chapters the content no longer has
        const view = s.view === 'quest' ? 'path' : s.view;
        return { ...s, view, track: C.byId(s.track) ? s.track : null };
      }
    } catch {}
    return { on: false, paths: {}, skipped: [], track: null, view: 'map' };
  }
  const save = () => localStorage.setItem(KEY, JSON.stringify(st));
  const done = (id) => !!st.paths[id] || st.skipped.includes(id);
  // a part opens when what it needs from earlier parts is done; its chapters
  // open as their own requirements are met (finished ones stay finished)
  const partOpen = (p) => p.requires.every(done);
  const open = (t) => t.requires.every(done) && partOpen(C.partOf(t.id));
  const quest = () => run?.state === 'playing' ? C.byId(run.path).quests[run.idx] : null;
  // a new quest: nothing typed, nothing on screen yet
  const fresh = () => { lines = []; mem = {}; nudge = ''; if (run) run.qsecs = 0; api.mark(); };

  function setOn(on) {
    st.on = on; save();
    panel.hidden = !on;
    toggle.classList.toggle('on', on);
    toggle.setAttribute('aria-pressed', on);
    clearInterval(timer);
    api.show(on);
    lastTick = performance.now();
    if (on) { timer = setInterval(tick, 1000); render(); check(); }
  }

  // time counts only while a quest is on screen and the tab is visible
  function tick() {
    const now = performance.now();
    if (quest() && st.view === 'quest' && document.visibilityState === 'visible') {
      const dt = Math.min(now - lastTick, 3000) / 1000;
      run.secs += dt; run.qsecs += dt;
    }
    lastTick = now;
    const live = panel.querySelector('.t-live-time');
    if (live && run) live.textContent = clock(run.secs);
    // a hint that opens after a while: count down, then show it
    const lock = panel.querySelector('[data-unlock]');
    if (lock && run) {
      const left = Number(lock.dataset.unlock) - run.qsecs;
      if (left <= 0) render(); else lock.querySelector('.t-left').textContent = clock(left);
    }
    if (Math.floor(now / 1500) !== Math.floor((now - 1000) / 1500)) check();
  }

  // --- runs --------------------------------------------------------------------------
  function startRun(id) {
    const t = C.byId(id);
    if (!t || !(open(t) || done(id))) return;
    run = { path: id, code: newCode(), now: 0, idx: 0, cmds: 0, secs: 0, qsecs: 0, help: {}, penalty: 0, state: 'resetting' };
    st.track = id; st.view = 'quest'; justDone = null; finished = null; save();
    expectReset = true;
    api.reset();
    render();
  }
  function stopRun(note) {
    run = null; justDone = null;
    if (st.view === 'quest') st.view = st.track ? 'path' : 'map';
    if (note) api.toast(note);
    save(); render();
  }
  // the fresh machine is up and logged in: give it this chapter's files and
  // services, then start the clock
  async function begin(s) {
    const r = run;
    r.state = 'planting';
    r.now = Date.now();
    let setup;
    try { setup = (await C.byId(r.path).setup?.(r.code, r.now)) || {}; }
    catch (e) { console.error(e); stopRun('This chapter could not be set up. Try it again.'); return; }
    if (run !== r) return;
    api.plant(setup.files || []);
    api.services(setup.services || []);
    r.state = 'playing';
    prevHist = s.history;
    fresh();
    lastTick = performance.now();
    render();
  }
  // s: the probe that showed the quest done; it is also where the next one starts from.
  // learn: what the done card says instead of the quest's own lesson
  function questDone(q, s, learn) {
    run.cmds += lines.length;
    justDone = learn ? { ...q, learn } : q;
    run.idx++;
    if (run.idx >= C.byId(run.path).quests.length) { finishRun(); return; }
    fresh();
    mem.base = { cwd: s.cwd, files: s.files };
    api.toast(`Quest complete: ${q.title}`);
  }
  function finishRun() {
    const id = run.path, t = C.byId(id), part = C.partOf(id);
    const cmds = run.cmds, secs = Math.round(run.secs), pts = score(id, cmds, secs, run.penalty);
    const helps = Object.values(run.help).reduce((n, h) => n + h.hints + (h.answer ? 1 : 0), 0);
    const prev = st.paths[id];
    st.paths[id] = !prev || pts > prev.score ? { score: pts, cmds, secs, plays: (prev?.plays || 0) + 1 } : { ...prev, plays: prev.plays + 1 };
    st.skipped = st.skipped.filter(x => x !== id);
    finished = { id, score: pts, cmds, secs, helps, penalty: run.penalty, best: prev ? (pts > prev.score ? 'new best' : `best ${prev.score}`) : '' };
    run = null;
    st.view = prev ? 'path' : 'map';
    const opened = C.chapters.filter(x => x.requires.includes(id) && open(x) && !done(x.id));
    const partDone = part.chapters.every(x => done(x.id));
    api.toast(!prev && C.chapters.every(x => done(x.id)) ? 'Training complete.'
      : !prev && partDone ? `${part.title}: part complete · ${pts} points`
      : `${t.title}: ${pts} points` + (opened.length ? ` · ${plural(opened.length, 'new chapter')} open` : ''));
    save();
  }
  function skipChapter(id) {
    const t = C.byId(id);
    if (!tierOf(t).skippable || !open(t) || done(id)) return;
    st.skipped.push(id);
    if (run?.path === id) run = null;
    justDone = null; finished = null; st.view = 'map'; save(); render();
  }
  // paid help: the next hint, or the answer
  function helpOf(q) { return (run.help[q.id] ??= { hints: 0, answer: false }); }
  function openHint() {
    const q = quest(), t = tierOf(C.byId(run.path));
    if (!q || run.qsecs < t.unlock) return;
    const h = helpOf(q);
    if (t.free + h.hints >= q.hints.length) return;
    h.hints++; run.penalty += t.hintCost; render();
  }
  function openAnswer() {
    const q = quest(), t = tierOf(C.byId(run.path));
    if (!q || !t.answer || helpOf(q).answer) return;
    helpOf(q).answer = true; run.penalty += t.answer; render();
  }

  async function check() {
    if (!st.on || busy || !run) return;
    busy = true;
    try {
      const q0 = quest();
      // also look at the next quest's files, to know where it starts from
      const after = q0 && C.byId(run.path).quests[run.idx + 1];
      const s = await api.probe([...new Set([...questPaths(q0 || {}, run), ...questPaths(after || {}, run)])]);
      if (!run || !s?.ready) return;
      if (run.state === 'booting') { await begin(s); return; }
      if (run.state !== 'playing') return;
      const typed = newLines(prevHist ?? s.history, s.history);
      prevHist = s.history;
      const q = quest();
      if (!q || q !== q0) return;             // the run moved on while we looked
      lines.push(...typed);
      mem.base ??= { cwd: s.cwd, files: s.files };          // how things stood when the quest began
      const v = buildView(s, { lines, screen: api.screen(), base: mem.base });
      if (!q.check(v, mem, run)) {
        const n = q.nudge?.(v, mem, run) || '';
        if (n !== nudge) { nudge = n; render(); }
        const live = panel.querySelector('.t-live-cmds');
        if (live) live.textContent = plural(run.cmds + lines.length, 'command');
        return;
      }
      // a quest finished in a way that also does the next one (vi's :wq both saves and leaves)
      const chained = q.chain?.(v, mem, run);
      questDone(q, s);
      if (chained && quest()) questDone(quest(), s, q.chainLearn);
      render(true);
    } finally { busy = false; }
  }

  // --- rendering -------------------------------------------------------------------
  function render(flash = false) {
    if (st.view === 'quest' && !run) st.view = st.track ? 'path' : 'map';
    if (st.view === 'path' && !st.track) st.view = 'map';
    const res = Object.values(st.paths);
    const x = { c: C, st, run, lines, nudge, justDone, finished, flash, done, open, partOpen, par,
      score: { played: res.length, total: res.reduce((n, r) => n + r.score, 0), cmds: res.reduce((n, r) => n + r.cmds, 0), secs: res.reduce((n, r) => n + r.secs, 0) } };
    panel.innerHTML = ui.head(x) + '<div class="t-body">' + ui.doneCard(x)
      + (st.view === 'map' ? ui.mapView(x) : st.view === 'path' ? ui.pathView(x) : ui.questView(x))
      + ui.foot(x) + '</div>';
    ui.fitEdges(panel);

    const on = (sel, fn) => panel.querySelectorAll(sel).forEach(el => el.addEventListener('click', () => fn(el)));
    const q = quest();
    on('.t-close', () => setOn(false));
    on('.t-fold', () => { panel.classList.toggle('folded'); ui.fitEdges(panel); });
    on('.t-mapbtn', () => { st.view = 'map'; save(); render(); });
    on('.t-type', () => { api.send(q.try); api.focus(); });
    on('.t-hintbtn', openHint);
    on('.t-answerbtn', () => {
      const t = tierOf(C.byId(run.path));
      if (confirm(`Show the answer? It takes ${t.answer} points off this run's score.`)) openAnswer();
    });
    on('.t-skippath', () => skipChapter(st.track));
    on('[data-start]', (el) => startRun(el.dataset.start));
    on('[data-resume]', () => { st.track = run.path; st.view = 'quest'; save(); render(); api.focus(); });
    on('.t-restartrun', () => { if (confirm('Restart this chapter? The machine starts afresh and the run begins again.')) startRun(run.path); });
    on('[data-path]', (el) => {
      const t = C.byId(el.dataset.path);
      if (!open(t) && !done(t.id) && run?.path !== t.id) {
        const need = [...new Set([...C.partOf(t.id).requires, ...t.requires])].filter(r => !done(r));
        api.toast(`Finish ${need.map(r => C.byId(r).title).join(' and ')} first`);
        return;
      }
      st.track = t.id; st.view = 'path'; finished = null; save(); render();
    });
    on('.t-restart', () => {
      if (!confirm('Start the training over? All chapters and scores are reset.')) return;
      st = { on: true, paths: {}, skipped: [], track: null, view: 'map' };
      run = null; justDone = null; finished = null; save();
      render();
    });
  }

  toggle.onclick = () => setOn(!st.on);
  if (new URLSearchParams(location.search).get('mode') === 'training') st.on = true;
  setOn(st.on);

  return {
    // The training machine started (a boot, a reboot or a loaded save). When a
    // run asked for it, wait for its login; otherwise a run in progress no
    // longer matches the machine, and stops.
    attach() {
      prevHist = null;
      if (expectReset && run) { expectReset = false; run.state = 'booting'; return; }
      expectReset = false;
      if (run) stopRun('The training machine was restarted, so this run stopped. Start the chapter again.');
    },
    poke() { if (st.on && run) { clearTimeout(this._t); this._t = setTimeout(check, 250); } },
  };
}
