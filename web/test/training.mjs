// Training content tests.
//   node web/test/training.mjs --static     check the content: ids, requirements,
//                                           layout, deterministic setups
//   node web/test/training.mjs [ids...]      play chapters (all by default) on a
//                                           headless training machine: plant each
//                                           setup, type every quest's solution and
//                                           require its check to pass (and not to
//                                           pass before anything was typed)
// Each chapter is played in a child process of its own, on a freshly booted kernel.
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import content, { PARTS } from '../training/content/index.js';
import { buildContent } from '../training/content.js';
import { newLines } from '../training/lib.js';
import { buildView, questPaths } from '../training/view.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const CODE = 'NX-1A2B-3C';

// --- static checks ---------------------------------------------------------------
async function statics() {
  const fail = [];
  if (content.errors.length) fail.push(...content.errors);
  const ids = PARTS.flatMap(p => p.chapters.map(c => c.id));
  if (content.chapters.length !== ids.length) fail.push(`only ${content.chapters.length} of ${ids.length} chapters loaded`);
  for (const p of content.parts) {
    const spots = p.chapters.map(c => `${c.row}:${Math.round(c.x)}`);
    if (new Set(spots).size !== spots.length) fail.push(`${p.id}: chapters overlap on the map`);
  }
  const now = Date.UTC(2026, 11, 4, 12, 0, 0);
  for (const ch of content.chapters) {
    const a = JSON.stringify(await ch.setup?.(CODE, now) ?? {}), b = JSON.stringify(await ch.setup?.(CODE, now) ?? {});
    if (a !== b) fail.push(`${ch.id}: setup is not deterministic`);
    for (const q of ch.quests) if (!q.try && !q.solve) fail.push(`${ch.id}/${q.id}: nothing to solve it with`);
  }
  // a broken chapter is dropped with what requires it, and reported
  const broken = buildContent([{ id: 'x', title: 'x', blurb: '', chapters: [
    { id: 'a', title: 'A', icon: 'flag', tier: 2, requires: [], quests: [{ id: 'q', title: 'Q', goal: 'g', hints: ['h'] }] },
    { id: 'b', title: 'B', icon: 'flag', tier: 2, requires: ['a'], quests: [{ id: 'q', title: 'Q', goal: 'g', hints: ['h'], check: () => true }] },
  ] }]);
  if (broken.chapters.length !== 0 || broken.errors.length < 2) fail.push('validation does not drop broken chapters');
  for (const f of fail) console.log('FAIL ' + f);
  console.log(fail.length ? `${fail.length} problem(s)` : `content ok: ${content.chapters.length} chapters in ${content.parts.length} parts`);
  return fail.length ? 1 : 0;
}

// --- playing a chapter -------------------------------------------------------------
// the terminal's lines, roughly as xterm would show them
function screenLines(text) {
  return text.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').replace(/\x1b[()][A-Z0-9]/g, '').replace(/\x1b./g, '')
    .split(/\r?\n/).map(l => l.split('\r').filter(Boolean).pop() || '');
}
async function play(id, chainRoute = false) {
  const { createKernel, boot, DEFAULT_CMDLINE } = await import('../kernel/index.js');
  const { memoryHub } = await import('../net/links.js');
  const { LanRouter } = await import('../net/router.js');
  const { probe, plant, setServices } = await import('../training/host.js');
  const ch = content.byId(id);
  let output = '';
  const k = createKernel({ cmdline: `${DEFAULT_CMDLINE} host=training`, write(b) { output += Buffer.from(b).toString('utf8'); }, onHalt() {} });
  k.termResize(60, 250);
  k.udpServices = new Map();
  const hub = memoryHub(), gwPort = hub.port(), gw = new LanRouter({ send: (f) => gwPort.send(f) });
  gwPort.onframe = (f) => gw.receive(f);
  const link = hub.port(), dev = k.attachEther({ name: 'eth0', mac: '52:54:00:12:34:57', link });
  link.onframe = (f) => dev.receive(f);
  boot(k, new Uint8Array(gunzipSync(readFileSync(path.join(here, '..', 'rootfs.cpio.gz')))), '/init');
  for (let t = 0; !probe(k, []).ready || !output.includes(':~$ '); t += 100) {
    if (t > 30000) { console.log(`FAIL ${id}: no login`); return 1; }
    await sleep(100);
  }
  await sleep(1500);                                    // DHCP
  const run = { code: CODE, now: Date.now() };
  const setup = (await ch.setup?.(run.code, run.now)) || {};
  plant(k, setup.files || []);
  setServices(k, setup.services || []);
  let prevHist = probe(k, []).history;
  const type = (s) => k.termInput(new TextEncoder().encode(s.replace(/\n/g, '\r')));
  let failed = 0;
  for (let qi = 0; qi < ch.quests.length; qi++) {
    const q = ch.quests[qi];
    const paths = questPaths(q, run);
    const mark = output.length, lines = [], mem = {};
    const s0 = probe(k, paths);
    const base = { cwd: s0.cwd, files: s0.files };
    const judge = () => {
      const s = probe(k, paths);
      lines.push(...newLines(prevHist, s.history));
      prevHist = s.history;
      const v = buildView(s, { lines, screen: screenLines(output.slice(mark)), base });
      const r = q.check(v, mem, run);
      // like the engine: whether it chains is asked at the moment it passes
      if (r && chained === null) chained = !!q.chain?.(v, mem, run);
      return r;
    };
    let chained = null;
    if (judge()) { console.log(`FAIL ${id}/${q.id}: passes before anything was typed`); failed++; }
    // a wrong attempt (a quest may say what one looks like) must not pass either
    if (q.wrong && !chainRoute) {
      const at = output.length;
      for (const st of await q.wrong(run)) { if (typeof st === 'string') { type(st); await sleep(700); } else await sleep(st.wait); }
      if (args.includes('--show-wrong')) console.log(screenLines(output.slice(at)).slice(-30).join('\n'));
      if (judge()) { console.log(`FAIL ${id}/${q.id}: a wrong attempt passes`); failed++; }
    }
    chained = null;
    const alt = chainRoute && q.chainSolve;
    const steps = [].concat(alt ? await q.chainSolve(run) : q.solve ? await q.solve(run) : `${q.try}\n`);
    let ok = false;
    // every step is played, as a learner would finish what they started (an nc left open would eat the next quest's typing)
    const watch = async (ms, all) => { for (let t = 0; t < ms && (all || !ok); t += 250) { await sleep(250); ok ||= judge(); } };
    for (const st of steps) {
      if (typeof st === 'string') { type(st); await watch(700, ok); } else await watch(ok ? 300 : st.wait, ok);
    }
    await watch(4000);
    if (ok && alt && !chained) { failed++; console.log(`FAIL ${id}/${q.id}: the chained route did not finish the next quest`); break; }
    if (ok) {
      console.log(`  ok ${id}/${q.id}${chained ? `, and ${ch.quests[qi + 1]?.id} with it` : ''}`);
      if (chained) qi++;
    } else {
      failed++;
      console.log(`FAIL ${id}/${q.id}\n---- screen ----\n${screenLines(output.slice(mark)).slice(-25).join('\n')}\n----------------`);
      break;                                           // later quests build on this one
    }
  }
  return failed ? 1 : 0;
}

// --- main ----------------------------------------------------------------------------
if (args.includes('--static')) process.exit(await statics());
const i = args.indexOf('--chapter');
if (i >= 0) process.exit(await play(args[i + 1], args.includes('--chained')));
const flags = args.filter(a => a.startsWith('--')), named = args.filter(a => !a.startsWith('--'));
const ids = named.length ? named : content.chapters.map(c => c.id);
let bad = 0;
// chapters with a chained route (a quest with chainSolve) are played both ways
const runs = ids.flatMap(id => [[id], ...(content.byId(id)?.quests.some(q => q.chainSolve) ? [[id, '--chained']] : [])]);
for (const [id, ...more] of runs) {
  const t = Date.now();
  const r = spawnSync(process.execPath, [fileURLToPath(import.meta.url), '--chapter', id, ...more, ...flags], { stdio: 'inherit', timeout: 600000 });
  console.log(`${r.status === 0 ? 'PASS' : 'FAIL'} ${id}${more.length ? ' (chained route)' : ''} (${((Date.now() - t) / 1000).toFixed(0)}s)`);
  if (r.status !== 0) bad++;
}
console.log(bad ? `${bad} run(s) failed` : `all ${ids.length} chapters solved (${runs.length} runs)`);
process.exit(bad ? 1 : 0);
