// The test bench: a chapter's scripts are run against cases, and judged by a
// service that alone knows the expected results.
//
// On the machine: /usr/local/bin/bench (a plain shell script the learner may
// read) and one directory per case in /usr/share/bench/TEST/N holding
//   args      the arguments, one per line (an empty file: no arguments)
//   stdin     what the script reads
//   dir/      files copied into the working directory the script runs in
//   kill      seconds after which the script gets SIGTERM (stdin stays open)
//   tmpclean  the script's temp directory ($TMPDIR) must be empty afterwards
//   show      files (relative to the working directory) to judge as well
// Expected results go only into the service config (host.js, kind 'bench').
//
// cases: { TEST: [{ args, stdin, dir: { path: text | { b64 } }, kill, tmpclean,
//                   show: [names], out, exit, match, files: { name: text } }] }
//   out:  expected stdout (null: not judged); exit: expected status (null: any)
//   match: 'exact' (the default; lines compared with spaces collapsed and
//          trailing empty lines dropped) or 'set' (the same lines, any order)
import { TIERS } from './tiers.js';

export const BENCH_PORT = 7357;
export const BENCH_DIR = '/usr/share/bench';
const END = '@@bench-end@@';
const FILE = '@@bench-file';

export const BENCH_SCRIPT = `#!/bin/sh
# bench: run a script against the test cases of a quest.
#   bench                list the tests
#   bench TEST SCRIPT    run SCRIPT on every case of TEST
# Each case is a directory in ${BENCH_DIR}/TEST: the arguments (one per line),
# stdin, and maybe the files to start with (dir/). The expected results are not
# on this machine: what the script did goes to the bench service (udp ${BENCH_PORT}),
# which says whether it passed.
BENCH=${BENCH_DIR}
PORT=${BENCH_PORT}
if [ $# -lt 2 ]; then
  echo "usage: bench TEST SCRIPT"
  echo "tests:"
  ls "$BENCH" 2>/dev/null | sed 's/^/  /'
  exit 2
fi
test=$1
script=$2
[ -d "$BENCH/$test" ] || { echo "bench: there is no test called $test" >&2; exit 2; }
case $script in /*) ;; *) script=$PWD/$script ;; esac
[ -f "$script" ] && [ -x "$script" ] || { echo "bench: $script is not an executable file (chmod +x?)" >&2; exit 2; }
work=$(mktemp -d /tmp/bench.XXXXXX)
trap 'rm -rf "$work"' EXIT
pass=0
total=0
for n in $(ls "$BENCH/$test" | sort -n); do
  c=$BENCH/$test/$n
  total=$((total + 1))
  rm -rf "$work/run" "$work/tmp"
  mkdir -p "$work/run" "$work/tmp"
  [ -d "$c/dir" ] && cp -R "$c/dir/." "$work/run/"
  set --
  while IFS= read -r a; do set -- "$@" "$a"; done < "$c/args"
  if [ -f "$c/kill" ]; then
    # stopped while it still reads its input
    ( cat "$c/stdin"; sleep 3 ) | ( cd "$work/run" && export TMPDIR="$work/tmp" && exec timeout -s TERM "$(cat "$c/kill")" "$script" "$@" ) > "$work/out" 2> "$work/err"
  else
    ( cd "$work/run" && export TMPDIR="$work/tmp" && exec timeout 10 "$script" "$@" ) < "$c/stdin" > "$work/out" 2> "$work/err"
  fi
  code=$?
  {
    echo "ANSWER $test $n $code"
    head -c 6000 "$work/out"
    [ -n "$(tail -c 1 "$work/out")" ] && echo
    if [ -f "$c/tmpclean" ]; then echo "${FILE} TMPDIR"; ls -A "$work/tmp"; fi
    if [ -f "$c/show" ]; then
      while IFS= read -r f; do
        echo "${FILE} $f"
        [ -f "$work/run/$f" ] && head -c 2000 "$work/run/$f"
        [ -n "$(tail -c 1 "$work/run/$f" 2>/dev/null)" ] && echo
      done < "$c/show"
    fi
    echo "${END}"
  } > "$work/msg"
  reply=$(nc -u -w1 127.0.0.1 $PORT < "$work/msg")
  [ -n "$reply" ] || reply="FAIL no answer from the bench service"
  case $reply in PASS*) pass=$((pass + 1)); echo "case $n: pass" ;;
    *) echo "case $n: FAIL"
       echo "$reply" | tail -n +2
       [ -s "$work/err" ] && { echo "  your script's errors:"; head -n 3 "$work/err" | sed 's/^/  ! /'; } ;;
  esac
done
echo "$pass/$total passed"
[ "$pass" = "$total" ]
`;

// The files and the service config for a chapter's tests.
export function benchSetup(tier, cases) {
  const files = [{ path: '/usr/local/bin/bench', owner: 0, mode: 0o755, text: BENCH_SCRIPT }];
  const quests = {};
  for (const [test, list] of Object.entries(cases)) {
    quests[test] = list.map((c, i) => {
      const at = `${BENCH_DIR}/${test}/${i + 1}`;
      const put = (name, text) => files.push({ path: `${at}/${name}`, owner: 0, mode: 0o644, text });
      put('args', (c.args || []).map(a => a + '\n').join(''));
      put('stdin', c.stdin || '');
      for (const [p, v] of Object.entries(c.dir || {})) {
        files.push(typeof v === 'string' ? { path: `${at}/dir/${p}`, owner: 0, mode: 0o644, text: v } : { path: `${at}/dir/${p}`, owner: 0, mode: 0o644, b64: v.b64 });
      }
      if (c.kill) put('kill', `${c.kill}\n`);
      if (c.tmpclean) put('tmpclean', '');
      if (c.show) put('show', c.show.map(f => f + '\n').join(''));
      return { out: c.out ?? null, exit: c.exit ?? null, match: c.match || 'exact', tmpclean: !!c.tmpclean, files: c.files || {} };
    });
  }
  return { files, service: { kind: 'bench', port: BENCH_PORT, reveal: (TIERS[tier] || TIERS[2]).bench, quests } };
}

// --- judging (runs in the worker, from host.js) -------------------------------------
const norm = (t) => {
  const ls = String(t).split('\n').map(l => l.trim().replace(/\s+/g, ' '));
  while (ls.length && !ls[ls.length - 1]) ls.pop();
  return ls;
};
const same = (got, want, match) => {
  const a = norm(got), b = norm(want);
  if (match === 'set') { a.sort(); b.sort(); }
  return a.length === b.length && a.every((l, i) => l === b[i]);
};
// a message from the bench script: the header, stdout, then the extra files
export function parseAnswer(text) {
  const lines = text.split('\n');
  const m = lines[0].match(/^ANSWER (\S+) (\d+) (\d+)/);
  if (!m) return null;
  const parts = { out: [] }, order = ['out'];
  let cur = 'out';
  for (const l of lines.slice(1)) {
    if (l === END) break;
    if (l.startsWith(FILE + ' ')) { cur = l.slice(FILE.length + 1); parts[cur] = []; order.push(cur); continue; }
    parts[cur].push(l);
  }
  const join = (k) => parts[k] ? parts[k].join('\n') : null;
  return { test: m[1], n: +m[2], code: +m[3], out: join('out'), tmp: join('TMPDIR'), files: Object.fromEntries(order.slice(1).filter(k => k !== 'TMPDIR').map(k => [k, join(k)])) };
}
const show = (label, text) => {
  const ls = norm(text);
  return [`  ${label}:`, ...(ls.length ? ls.slice(0, 12).map(l => `  | ${l}`) : ['  (nothing)']), ...(ls.length > 12 ? ['  | ...'] : [])];
};
// PASS, or FAIL with as much detail as the tier allows
export function judge(spec, a, reveal) {
  const why = [];
  if (spec.exit != null && a.code !== spec.exit) why.push(['exit', `exit status ${a.code}, expected ${spec.exit}`]);
  if (spec.out != null && !same(a.out, spec.out, spec.match)) why.push(['out', 'wrong output']);
  for (const [f, want] of Object.entries(spec.files)) {
    if (a.files[f] == null || !same(a.files[f], want, 'exact')) why.push(['file', `wrong contents in ${f}`, f]);
  }
  if (spec.tmpclean && (a.tmp || '').trim()) why.push(['tmp', `left temp files behind: ${norm(a.tmp).join(' ')}`]);
  if (!why.length) return { ok: true, text: 'PASS' };
  const at = `${BENCH_DIR}/${a.test}/${a.n}`;
  const lines = ['FAIL'];
  if (reveal === 'count') return { ok: false, text: lines.join('\n') };
  lines.push(...why.map(w => '  ' + w[1]), `  case files: ${at}`);
  if (reveal === 'diff') {
    for (const [kind, , f] of why) {
      if (kind === 'out') lines.push(...show('expected', spec.out), ...show('got', a.out));
      if (kind === 'file') lines.push(...show(`expected in ${f}`, spec.files[f]), ...show(`got in ${f}`, a.files[f] ?? '(no such file)'));
    }
  }
  return { ok: false, text: lines.join('\n') };
}
