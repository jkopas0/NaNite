// The training content: parts, each a list of chapter modules. To add a
// chapter, write a module like the ones in basics/ or breach/ and list it
// here; the map, the progress counts and the completion text follow.
import { buildContent } from '../content.js';
import hello from './basics/hello.js';
import around from './basics/around.js';
import make from './basics/make.js';
import power from './basics/power.js';
import net from './basics/net.js';
import edit from './basics/edit.js';
import run from './basics/run.js';
import vault from './basics/vault.js';
import ctf from './basics/ctf.js';
import args from './tools/args.js';
import branch from './tools/branch.js';
import loops from './tools/loops.js';
import parse from './tools/parse.js';
import robust from './tools/robust.js';
import watch from './tools/watch.js';
import triage from './tools/triage.js';
import trail from './breach/trail.js';
import persist from './breach/persist.js';
import unwrap from './breach/unwrap.js';
import knock from './breach/knock.js';
import report from './breach/report.js';

export const PARTS = [
  { id: 'basics', title: 'The basics',
    blurb: 'Learn the command line from the first command up, ending in a capture-the-flag.',
    chapters: [hello, around, make, power, net, edit, run, vault, ctf] },
  { id: 'tools', title: 'Tooling up',
    blurb: 'Before you chase the intruder, build the tools for it: shell scripts, tested on a bench that keeps its answers to itself.',
    chapters: [args, branch, loops, parse, robust, watch, triage] },
  { id: 'breach', title: 'After the breach',
    blurb: 'The intruder from the finale got in for real. Investigate and clean up, with less help and more at stake.',
    chapters: [trail, persist, unwrap, knock, report] },
];

export default buildContent(PARTS);
