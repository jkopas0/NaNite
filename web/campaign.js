// Training mode: a questline that teaches the Linux command line to people
// who have never used one. Each quest is checked from outside the machine:
// the worker reports the learner's shell (working directory, home, which
// commands are running), the lines it appended to ~/.ash_history, and the
// state of files the quest names (see probe() in worker.js).
//
// Quests are judged by results, not by the commands used to get them: what
// the terminal showed, where the shell is standing and what the files hold.
// Quest checks get  s = { out, saw(), line(), cwd, cwd0, home, user, host, ip,
//                         procs, files, f0, created(), changed(), lines, ran(), replay }
//   out:   lines the terminal showed since the quest started, prompts left out
//   files: { path: {type, mode, ino, mtime, size, text, names} | null } for the
//          quest's `paths`; f0 and cwd0 are the same as they were at the start
//   lines: command lines typed since the quest started (they count for the score)
// and a per-quest scratch object `mem`.
//
// Quests are grouped into paths. Paths form a map: a path opens once every
// path it `requires` is finished, and the learner picks which open path to
// take next. `row` and `col` place the path on the map (cols are 0..2).

const KEY = 'nanite-training-v4';
const PAGERS = ['less', 'more', 'most'];
const EDITORS = ['vi', 'vim', 'nano', 'ed', 'emacs'];
const STATION = '/var/lib/station';
// the finale's case (see finaleFiles)
const STASH = '/var/tmp/.m';
const AUTHLOG = '/var/log/station/auth.log';
const CONSOLE_PORT = 31337;

const CHAPTERS = [
  // basic paths show the command on the card, and their quests can be skipped
  { id: 'hello', title: 'Hello, machine', icon: 'prompt', row: 0, col: 1, requires: [], basic: true,
    blurb: 'Your first commands: who you are, where you are, what is here.' },
  { id: 'around', title: 'Finding your way', icon: 'compass', row: 1, col: 1, requires: ['hello'], basic: true,
    blurb: 'Move between directories and learn how paths work.' },
  { id: 'make', title: 'Making things', icon: 'folder', row: 2, col: 0, requires: ['around'],
    blurb: 'Create, write, copy, rename and delete files.' },
  { id: 'power', title: 'Power tools', icon: 'search', row: 2, col: 1, requires: ['around'],
    blurb: 'Get help, search inside files and chain commands together.' },
  { id: 'net', title: 'Network', icon: 'net', row: 2, col: 2, requires: ['around'],
    blurb: 'Your address, your gateway, ping and names.' },
  { id: 'edit', title: 'Editing text', icon: 'pencil', row: 3, col: 0, requires: ['make'],
    blurb: 'Page through long output and survive the vi editor.' },
  { id: 'run', title: 'Running the machine', icon: 'cpu', row: 3, col: 1, requires: ['make'],
    blurb: 'Processes, Ctrl+C, root, and your first script.' },
  { id: 'vault', title: "Ada's vault", icon: 'key', row: 3, col: 2, requires: ['power', 'make'],
    blurb: 'Track down the access code Ada hid on this machine.' },
  { id: 'ctf', title: 'Capture the flag', icon: 'flag', row: 4, col: 1, requires: ['edit', 'run', 'vault', 'net'],
    blurb: 'The finale: someone broke in after Ada left. Investigate and recover the flag they took.' },
];

const QUESTS = [
  // --- hello (basic: the command is shown, the quest can be skipped) -------
  { ch: 'hello', id: 'whoami', title: 'Say hello',
    story: 'The big box is a terminal. Instead of clicking, you type a command and press Enter, and the machine answers. Every quest here checks itself: just do it in the terminal.',
    goal: 'Ask the machine who you are.', try: 'whoami',
    hint: 'Click in the terminal, type `whoami` and press Enter.',
    learn: 'A command is a word you type and run with Enter. `whoami` printed your user name: **user**.',
    // results: your user name on a line of its own, or id's "uid=1001(user)"
    check: (s) => s.line(s.user) || s.saw(new RegExp(`uid=\\d+\\(${reEsc(s.user)}\\)`)) },
  { ch: 'hello', id: 'pwd', title: 'Where am I?',
    story: 'The terminal is always "standing" in one folder, called the working directory. Linux calls folders directories.',
    goal: 'Print the directory you are in.', try: 'pwd',
    hint: '`pwd` stands for "print working directory".',
    learn: 'You are in `/home/user`, your home directory. Paths start at `/`, the top of everything, and each `/` goes one directory deeper. `~` is a shortcut for your home.',
    check: (s) => s.line(s.cwd) || s.line(s.home) },
  { ch: 'hello', id: 'ls', title: 'Look around',
    story: 'Someone left something in your home directory.',
    goal: 'List the files in this directory.', try: 'ls',
    hint: '`ls` is short for "list".',
    learn: '`ls` lists what is in the current directory. There is a file called `welcome.txt`.',
    check: (s) => s.saw(/(^|[\s/])welcome\.txt(\s|$)/) },
  { ch: 'hello', id: 'cat-welcome', title: 'A note for you',
    story: 'Text files can be printed straight into the terminal.',
    goal: 'Read `welcome.txt`.', try: 'cat welcome.txt',
    hint: 'Type `cat` followed by a space and the file name. Tip: type `cat wel` and press Tab, and the terminal completes the name for you.',
    learn: '`cat` prints a file. Most commands take arguments: extra words after the command that say what to work on.',
    paths: ['~/welcome.txt'], check: (s) => s.shown('~/welcome.txt') },
  { ch: 'hello', id: 'ls-a', title: 'Hidden things',
    story: 'Ada mentioned files that start with a dot. Plain `ls` skips them.',
    goal: 'List all files, hidden ones included.', try: 'ls -a',
    hint: 'Options change how a command behaves. They start with a dash: `ls -a` means "ls, all files".',
    learn: 'Options like `-a` start with a dash. Files whose names start with `.` are hidden; they usually hold settings. You found `.ada_note`.',
    check: (s) => s.saw(/(^|[\s/])\.ada_note(\s|$)/) },
  { ch: 'hello', id: 'cat-note', title: "Ada's note",
    story: 'Hidden or not, a file is a file.',
    goal: 'Read `.ada_note`.', try: 'cat .ada_note',
    hint: 'Same as before: `cat` and the file name, dot included.',
    learn: 'Ada says the code is somewhere under `/var/lib/station`. First you need to learn to move around.',
    paths: ['~/.ada_note'], check: (s) => s.shown('~/.ada_note') },

  // --- finding your way (basic) --------------------------------------------
  { ch: 'around', id: 'cd-etc', title: 'Into the settings',
    story: 'The `/etc` directory holds the system\'s settings, as plain text files.',
    goal: 'Change into the `/etc` directory.', try: 'cd /etc',
    hint: '`cd` means "change directory". Watch the prompt: it shows where you are.',
    learn: '`cd /etc` moved you. A path that starts with `/` is absolute: it works from anywhere. The prompt now ends in `/etc$`.',
    check: (s) => s.cwd === '/etc' && s.cwd0 !== '/etc' },
  { ch: 'around', id: 'hostname', title: "The machine's name",
    story: 'Now that you are in `/etc`, you can name files in it directly.',
    goal: 'Read the file `hostname` in `/etc`.', try: 'cat hostname',
    hint: 'Because you are in `/etc`, `cat hostname` is enough. From anywhere else you would type `cat /etc/hostname`.',
    learn: 'A path without a leading `/` is relative: it starts from where you are. This practice machine is called `training`, which is also in your prompt.',
    check: (s) => s.line(s.host) },
  { ch: 'around', id: 'cd-up', title: 'One level up',
    story: 'Every directory has a parent, the one that contains it. Its nickname is `..`.',
    goal: 'Go up to the parent directory.', try: 'cd ..',
    hint: 'Type `cd ..` (two dots) and look at the prompt.',
    learn: '`..` means "the directory above". From `/etc` that is `/`, the root of the whole system. A single `.` means "here".',
    // result: standing in the parent of where the quest began
    check: (s) => s.cwd0 !== '/' ? s.cwd === (s.cwd0.replace(/\/[^/]+\/?$/, '') || '/') : s.ran('cd', /\.\./) },
  { ch: 'around', id: 'cd-home', title: 'Home again',
    story: 'Wherever you wander, there is always a quick way back.',
    goal: 'Go back to your home directory.', try: 'cd',
    hint: '`cd` on its own takes you home. `cd ~` does the same.',
    learn: '`cd` with no argument goes home. The prompt shows `~` again.',
    check: (s) => s.cwd === s.home && s.cwd0 !== s.home },

  // From here on the card says what to do, never how: the tool is in the
  // hint and the full command is behind "Show the answer".
  // --- making things -------------------------------------------------------
  { ch: 'make', id: 'mkdir', title: 'A place for your work',
    story: 'Time to make something of your own, starting with a directory of your own.',
    goal: 'Create a directory called `projects` in your home.', try: 'mkdir projects',
    hint: 'The command is `mkdir`, short for "make directory". Give it the new name.',
    learn: '`mkdir` made a new directory. Linux names are case-sensitive: `projects` and `Projects` are different.',
    // a replay finds the directory already there; asking for it again is all that is left to do
    paths: ['~/projects'], check: (s) => s.files['~/projects']?.type === 'dir' && s.created('~/projects') },
  { ch: 'make', id: 'cd-projects', title: 'Step inside',
    goal: 'Make your new `projects` directory your working directory.', try: 'cd projects',
    hint: 'You already know how to change directories.',
    learn: 'You are in `~/projects`. Everything you make next lands here.',
    check: (s) => { const p = s.home.replace(/\/$/, '') + '/projects'; return s.cwd === p && s.cwd0 !== p; } },
  { ch: 'make', id: 'touch', title: 'An empty page',
    goal: 'Create an empty file called `notes.txt` in `~/projects`.', try: 'touch notes.txt',
    hint: '`touch` creates an empty file if it does not exist yet.',
    learn: '`touch` made an empty file. Check with `ls`.',
    paths: ['~/projects/notes.txt'], check: (s) => s.files['~/projects/notes.txt']?.type === 'file' && s.changed('~/projects/notes.txt') },
  { ch: 'make', id: 'redirect', title: 'Write it down',
    story: 'Any command that prints to the screen can print into a file instead.',
    goal: 'Put a line of text of your choice into `notes.txt`, replacing whatever is in it.', try: 'echo "Day 1: I learned the basics" > notes.txt',
    hint: '`echo` prints the text you give it. Put `>` and a file name after it to send that text into the file.',
    learn: '`>` sends output into a file and replaces what was there. Careful: it does not ask first.',
    paths: ['~/projects/notes.txt'],
    // result: new text in the file, and the old text gone rather than added to
    check: (s) => {
      const p = '~/projects/notes.txt', a = s.f0[p]?.text || '', b = s.files[p]?.text || '';
      return s.changed(p) && b.trim() !== '' && !(a.trim() && b !== a && b.startsWith(a));
    } },
  { ch: 'make', id: 'append', title: 'Add another line',
    goal: 'Add a second line to `notes.txt` without erasing the first.', try: 'echo "Day 2: making files" >> notes.txt',
    hint: 'A single `>` replaces the file. There is a double version that adds to the end.',
    learn: '`>>` appends; `>` overwrites. Run `cat notes.txt` to see both lines.',
    paths: ['~/projects/notes.txt'],
    // result: the old text still first, with more lines after it
    check: (s) => {
      const p = '~/projects/notes.txt', a = s.f0[p]?.text || '', b = s.files[p]?.text || '';
      const n = (t) => t.trim() ? t.trim().split('\n').length : 0;
      return a.trim() ? b.startsWith(a) && n(b) > n(a) : s.changed(p) && n(b) >= 2;
    } },
  { ch: 'make', id: 'cp', title: 'Make a copy',
    goal: 'Make a copy of `notes.txt` called `backup.txt`.', try: 'cp notes.txt backup.txt',
    hint: 'The copy command is `cp`. It takes the original first, then the new name.',
    learn: '`cp source destination` copies. The original stays as it was.',
    paths: ['~/projects/notes.txt', '~/projects/backup.txt'],
    check: (s) => { const b = s.files['~/projects/backup.txt']; return b?.type === 'file' && s.changed('~/projects/backup.txt') && b.text === s.files['~/projects/notes.txt']?.text; } },
  { ch: 'make', id: 'mv', title: 'Rename it',
    goal: 'Rename `backup.txt` to `old.txt`.', try: 'mv backup.txt old.txt',
    hint: 'Linux has no separate rename: you move the file to a new name with `mv`. (Replaying? Make `backup.txt` again first.)',
    learn: '`mv` moves or renames. `mv old.txt ~/` would move it to your home instead.',
    paths: ['~/projects/backup.txt', '~/projects/old.txt'],
    // result: backup.txt gone and old.txt holding what it held (the same file, or a copy of it)
    check: (s) => {
      const b0 = s.f0['~/projects/backup.txt'], o = s.files['~/projects/old.txt'];
      return !!b0 && !s.files['~/projects/backup.txt'] && o?.type === 'file' && (o.ino === b0.ino || o.text === b0.text);
    },
    nudge: (s) => !s.f0['~/projects/backup.txt'] ? 'There was no `backup.txt` when this quest began. Make one again, then rename it.' : '' },
  { ch: 'make', id: 'rm', title: 'Clean up',
    goal: 'Delete `old.txt`.', try: 'rm old.txt',
    hint: 'The command is `rm`, for "remove". Tiny Core asks `remove \'old.txt\'?` first: type `y` and press Enter.',
    learn: '`rm` deletes for good: there is no trash can. Tiny Core makes it ask first, but many Linux systems do not, so read the line before you press Enter.',
    paths: ['~/projects/old.txt'], check: (s) => !!s.f0['~/projects/old.txt'] && !s.files['~/projects/old.txt'],
    nudge: (s) => !s.f0['~/projects/old.txt'] ? 'There was no `old.txt` when this quest began. Make one again, then delete it.' : '' },

  // --- power tools ---------------------------------------------------------
  { ch: 'power', id: 'help', title: 'Ask for help',
    story: 'Nobody remembers every option. Commands can describe themselves.',
    goal: 'Get the list-files command to describe its own options.', try: 'ls --help',
    hint: 'Almost every command understands the option `--help`.',
    learn: '`--help` lists a command\'s options. Every command here is part of BusyBox; `busybox --help` lists them all.',
    check: (s) => s.saw(/Usage: ls\b/) },
  { ch: 'power', id: 'grep', title: 'Search inside files',
    story: '`/etc/passwd` lists every account on the system, one per line.',
    goal: 'Show only the line about your account in `/etc/passwd`.', try: 'grep user /etc/passwd',
    hint: '`grep` prints only the lines of a file that contain a word: the word first, then the file.',
    learn: '`grep` finds lines that match. The fields are separated by `:`: name, password placeholder, user number, group, comment, home and shell.',
    // result: your account's line, and not the whole file (root's line is the first one)
    check: (s) => s.block([new RegExp(`^${reEsc(s.user)}:[^:]*:\\d+:`)], [/^root:[^:]*:0:/]) },
  { ch: 'power', id: 'pipe', title: 'Connect commands',
    story: 'The output of one command can be fed straight into another.',
    goal: 'Count how many programs are in `/bin`, without counting by hand.', try: 'ls /bin | wc -l',
    hint: '`wc -l` counts lines. The `|` key (a pipe) sends one command\'s output into the next.',
    learn: 'Pipes let small commands work together. That is the core idea of the Linux command line.',
    // result: the number itself (find also counts /bin, hence the + 1)
    paths: ['/bin'], check: (s) => {
      const n = s.files['/bin']?.names?.length;
      return !!n && s.out.some(l => /^\s*\d+\s*$/.test(l) && [n, n + 1].includes(Number(l)));
    } },
  { ch: 'power', id: 'find', title: 'Find files by name',
    story: 'Searching inside files is one thing. Sometimes you need the files themselves.',
    goal: 'List every file under `/etc` whose name ends in `.conf`.', try: 'find /etc -name "*.conf"',
    hint: '`find` takes where to look, then a test such as `-name`. A `*` in the name matches anything.',
    learn: '`find` walks through directories and prints the paths that match. `*` is a wildcard: `*.conf` means "anything ending in .conf".',
    // result: one listing naming every .conf file directly in /etc and none of
    // the others, however it was made (find, ls with a wildcard, ls | grep ...)
    paths: ['/etc'], check: (s) => {
      const names = s.files['/etc']?.names || [];
      const word = (n) => new RegExp(`(^|[\\s/])${reEsc(n)}(\\s|$)`);
      const confs = names.filter(n => n.endsWith('.conf'));
      return confs.length > 0 && s.block(confs.map(word), names.filter(n => !n.endsWith('.conf')).map(word));
    } },

  // --- network -------------------------------------------------------------
  { ch: 'net', id: 'ifconfig', title: 'Your address',
    story: 'This practice machine has a network card, `eth0`, plugged into a small network of its own.',
    goal: "Find this machine's IP address.", try: 'ifconfig eth0',
    hint: '`ifconfig` shows the network interfaces. Look for `inet addr`.',
    learn: '`inet addr` is this machine\'s IP address, something like `10.0.2.15`. A router handed it out when the machine booted (that is DHCP).',
    check: (s) => !!s.ip && s.saw(new RegExp(`(^|[^\\d.])${reEsc(s.ip)}([^\\d.]|$)`)) },
  { ch: 'net', id: 'route', title: 'The way out',
    goal: 'Find out where this machine sends traffic for other networks.', try: 'route -n',
    hint: 'The routing table holds the answer; `route` shows it, and `-n` prints numbers instead of names.',
    learn: 'The `0.0.0.0` line is the default route: anything not on this network goes to the gateway, `10.0.2.2`.',
    check: (s) => s.saw(/^(0\.0\.0\.0|default)\s+(10\.0\.2\.2|gateway)\b/) },
  { ch: 'net', id: 'ping', title: 'Anybody there?',
    goal: 'Check that the gateway answers, three times.', try: 'ping -c 3 gateway',
    hint: '`ping` sends small "are you there?" packets. `-c` sets how many; without it, stop with Ctrl+C. The gateway is reachable by the name `gateway`.',
    learn: 'Each reply shows how long the round trip took. `ping` is the first thing to try when the network seems broken.',
    check: (s) => s.out.filter(l => /bytes from (10\.0\.2\.2|gateway)\b/.test(l)).length >= 3 },
  { ch: 'net', id: 'dns', title: 'Names and numbers',
    story: 'You reached the gateway by name. Something turned that name into an address.',
    goal: 'Ask the name server which address the name `gateway` has.', try: 'nslookup gateway',
    hint: '`nslookup` asks a DNS server about a name.',
    learn: 'DNS turns names into addresses. `cat /etc/resolv.conf` shows which server this machine asks.',
    // result: the name and its address side by side, from any tool that resolved it
    check: (s) => s.saw(/\bgateway\b.*\b10\.0\.2\.2\b|\b10\.0\.2\.2\b.*\bgateway\b/) },

  // --- editing -------------------------------------------------------------
  { ch: 'edit', id: 'less', title: 'Long reads',
    story: 'Some output is far longer than the screen, and scrolls straight past.',
    goal: 'Page through a long listing of `/bin` one screen at a time, then get back to the prompt.', try: 'ls -l /bin | less',
    hint: 'Pipe the listing into `less`. Space goes down a page, `b` goes back, `/word` searches and `q` quits.',
    learn: 'Pipe anything into `less` to read it at your own pace. Press `q` to get back to the prompt.',
    // what is being judged here is paging itself: a pager ran, and was left again
    check: (s, mem) => { const on = s.procs.some(p => PAGERS.includes(p)); if (on) mem.saw = true; return mem.saw && !on; } },
  { ch: 'edit', id: 'vi-write', title: 'Write with vi',
    story: 'One text editor is on nearly every Linux system: vi. It has modes: in normal mode keys are commands, in insert mode they type text.',
    goal: 'Write a new line into `poem.txt` with vi, save it, and leave the editor.', try: 'vi poem.txt',
    hint: 'Open the file with `vi` and its name. Press `i` to insert and type. Press Esc, then type `:wq` and Enter to write and quit.',
    learn: '`i` inserts, Esc returns to normal mode, `:w` writes and `:q` quits. Together, `:wq`.',
    paths: ['~/poem.txt', '~/projects/poem.txt'], par: 2, parTime: 120,
    // the skill is the editor, so one must have run; the result is a saved, non-empty poem
    check: (s, mem) => {
      const on = s.procs.some(p => EDITORS.includes(p));
      if (on) mem.saw = true;
      return mem.saw && !on && ['~/poem.txt', '~/projects/poem.txt'].some(p => s.changed(p) && s.files[p].text?.trim());
    } },
  { ch: 'edit', id: 'vi-escape', title: 'Escape from vi',
    story: 'Everyone gets stuck in vi once. Here is the escape hatch.',
    goal: 'Open `poem.txt` in vi, change something, and leave without saving the change.', try: 'vi poem.txt',
    hint: 'Make any change, press Esc, then type `:q!` and Enter. The `!` means "quit anyway, throw my changes away".',
    learn: '`:q!` quits without saving. Your poem is unchanged; check with `cat poem.txt`.',
    paths: ['~/poem.txt', '~/projects/poem.txt'], parTime: 90,
    check: (s, mem) => {
      const on = s.procs.some(p => EDITORS.includes(p));
      if (on) mem.saw = true;
      const poems = ['~/poem.txt', '~/projects/poem.txt'].filter(p => s.f0[p]);
      return mem.saw && !on && poems.length > 0 && poems.every(p => s.files[p]?.text === s.f0[p].text);
    } },

  // --- the vault -----------------------------------------------------------
  { ch: 'vault', id: 'station', title: 'The station',
    story: `Ada's note pointed at \`${STATION}\`. Time to look.`,
    goal: `See what is inside the station's \`logs\` directory.`, try: `ls ${STATION}/logs`,
    hint: 'Listing works on any directory, not just the one you are in: give it the full path.',
    learn: 'Two dozen logs, one per day. Reading each one would take a while.',
    check: (s) => s.saw('day-01.log') && s.saw('day-24.log') },
  { ch: 'vault', id: 'hunt', title: 'The hunt',
    story: 'Somewhere in those logs is a line with the words ACCESS CODE. Reading them one by one would take all day.',
    goal: 'Find the line with the access code, searching every log at once.', try: `grep -r "ACCESS CODE" ${STATION}`,
    hint: 'The search-inside-files command can search a whole directory with `-r`. Put words with spaces in quotes.',
    learn: '`-r` means recursive: into every directory below. The line printed shows the file name and the code.',
    parTime: 90, check: (s, mem, st) => s.saw(st.code) },
  { ch: 'vault', id: 'answer', title: 'Report in',
    goal: 'Save the code you found into a file called `answer.txt` in your home.', try: 'echo "PASTE-THE-CODE" > ~/answer.txt',
    hint: 'Write it the same way you wrote `notes.txt`. `~/answer.txt` names the file in your home from anywhere. Uppercase matters.',
    learn: 'Code accepted. You can now find, read and write anything you have permission for.',
    paths: ['~/answer.txt'], parTime: 60,
    check: (s, mem, st) => s.changed('~/answer.txt') && (s.files['~/answer.txt']?.text || '').toUpperCase().includes(st.code),
    nudge: (s) => s.files['~/answer.txt']?.text?.trim() ? '`answer.txt` does not hold the right code yet. Check the line the search printed, and look at what you saved.' : '' },

  // --- running the machine -------------------------------------------------
  { ch: 'run', id: 'ps', title: "What's running?",
    story: 'Every running program is a process, with a number called its PID.',
    goal: 'List the processes running in your session.', try: 'ps',
    hint: 'The command is two letters: `ps`, for "process status".',
    learn: '`ps` lists processes. Even this small system is running a dozen of them.',
    check: (s) => s.saw(/^\s*PID\s+\S/) },
  { ch: 'run', id: 'interrupt', title: 'Stop!',
    story: 'Sometimes a program takes too long, or never ends.',
    goal: 'Start a command that waits for five minutes, then stop it before it finishes.', try: 'sleep 300',
    hint: '`sleep` waits for a number of seconds. While it waits, hold Ctrl and press C (the ^C key on a phone).',
    learn: 'Ctrl+C interrupts the program in front of you. Ctrl+Z pauses it instead; `fg` brings it back.',
    // result: a sleep that ended well before its five minutes were up
    parTime: 40, check: (s, mem) => {
      const on = s.procs.includes('sleep');
      if (on) mem.since ??= Date.now();
      return !!mem.since && !on && Date.now() - mem.since < 280000;
    } },
  { ch: 'run', id: 'sudo', title: 'Superuser',
    story: 'Some things only the administrator, called root, may do.',
    goal: 'Ask the machine who you are, but as root.', try: 'sudo whoami',
    hint: 'Put `sudo` in front of a command to run it as root.',
    learn: '`sudo` runs one command as root. Root can change or delete anything, so use it only when a command needs it.',
    check: (s) => s.line('root') || s.saw(/\buid=0\(root\)/) },
  { ch: 'run', id: 'script', title: 'Your first script',
    story: 'A script is a text file full of commands. To run it like a program, it must be marked executable.',
    goal: 'Create `hello.sh` in `~/projects` holding a command that prints a greeting, and make it executable.',
    try: "echo 'echo Hello from my script' > hello.sh && chmod +x hello.sh",
    hint: 'Write the file like you wrote `notes.txt`; its text is itself an `echo` command. Then `chmod +x` adds the execute permission.',
    learn: '`chmod +x` sets the execute permission. `ls -l` shows permissions as letters like `-rwxr-xr-x`.',
    paths: ['~/projects/hello.sh', '~/hello.sh'], par: 2, parTime: 120,
    check: (s) => ['~/projects/hello.sh', '~/hello.sh'].some(p => s.files[p]?.type === 'file' && (s.files[p].mode & 0o111) && s.files[p].text?.trim() && s.changed(p)) },
  { ch: 'run', id: 'run-script', title: 'Run it',
    goal: 'Run your script.', try: './hello.sh',
    hint: 'Programs in the current directory need `./` in front of their name.',
    learn: '`./` means "the file right here". The shell looks for other commands in a list of directories called `PATH`; try `echo $PATH`.',
    // result: what the script says it prints, on a line of its own
    paths: ['~/projects/hello.sh', '~/hello.sh'], check: (s) => {
      const said = ['~/projects/hello.sh', '~/hello.sh'].flatMap(p => (s.files[p]?.text || '').split('\n'))
        .map(l => l.match(/^\s*(?:echo|printf)\s+(?:-\w+\s+)?(.*?)\s*$/)?.[1]).filter(Boolean)
        .map(a => a.replace(/^(['"])(.*)\1$/, '$2').replace(/\\n$/, '').trim()).filter(Boolean);
      return said.some(t => s.line(t)) || s.ran('hello.sh') || s.ran('sh', /hello\.sh/);
    } },

  // --- capture the flag (the finale) ---------------------------------------
  // Every answer comes from the machine itself; finaleCase() makes a new case
  // for each run. Paths here are spelled out because the files are planted.
  { ch: 'ctf', id: 'ctf-find', title: 'Uninvited guest',
    story: 'Ada\'s code was not the last secret on this machine. After she left, someone else got in, and left things behind. Whoever it was, every file they made belongs to user number 1337: an account that does not exist here.',
    goal: 'Find every file on the system that belongs to user number 1337.', try: 'find / -user 1337 2>/dev/null',
    hint: 'The tool that searches by name can also search by owner, and takes a user number. Searching all of `/` prints errors for places you may not look; `2>/dev/null` throws those away.',
    learn: 'Searching by owner turned up a hidden directory, `/var/tmp/.m`. Looking for files an unknown account owns is a standard first move when investigating a break-in.',
    par: 1, parTime: 150,
    check: (s) => s.block([/(^|[\s/])todo\.txt(\s|$)/, /(^|[\s/])payload\.bin(\s|$)/]) },
  { ch: 'ctf', id: 'ctf-notes', title: 'Their notes',
    goal: 'Read everything the intruder left in that directory, hidden files included.',
    try: `ls -la ${STASH} && cat ${STASH}/todo.txt ${STASH}/.ash_history`,
    hint: 'List the directory with hidden files showing, then print the text files. One of them is a shell history, like your own `~/.ash_history`. (Leave `payload.bin` for later: it is not text.)',
    learn: 'A to-do list and a shell history: together they say what was done and where the rest is. Shell histories are among the first things investigators read.',
    paths: [`${STASH}/todo.txt`, `${STASH}/.ash_history`], par: 3, parTime: 180,
    check: (s) => s.shown(`${STASH}/todo.txt`) && s.shown(`${STASH}/.ash_history`) },
  { ch: 'ctf', id: 'ctf-perm', title: 'Locked box',
    story: 'The history shows the first half went into your own home, in `~/.cache/.m`, and that the directory\'s permissions were changed afterwards.',
    goal: 'Read the README inside `~/.cache/.m`.', try: 'chmod u+x ~/.cache/.m && cat ~/.cache/.m/README',
    hint: 'Look at the directory\'s own permissions with `ls -ld`. On a directory, `r` lets you list the names in it and `x` lets you open what is inside. You own it, so `chmod` works without sudo.',
    learn: 'On a directory, `x` is what lets you reach the files inside; without it even readable files are out of reach. `chmod 600` took it away, `chmod u+x` gave it back.',
    paths: ['~/.cache/.m/README'], par: 3, parTime: 180,
    check: (s) => s.shown('~/.cache/.m/README') },
  { ch: 'ctf', id: 'ctf-rot', title: 'Scrambled',
    goal: 'Unscramble `half1.txt` to get the first half of the flag.', try: 'tr \'A-Za-z\' \'N-ZA-Mn-za-m\' < ~/.cache/.m/half1.txt',
    hint: 'Their shell history shows exactly how it was scrambled. That scramble, ROT13, undoes itself: run the same thing again.',
    learn: 'ROT13 moves every letter 13 places along the alphabet, so doing it twice gives the original. It hides text from a glance, not from anyone who tries. CTF flags usually look like `FLAG{...}`.',
    par: 2, parTime: 150,
    check: (s, mem, st) => s.saw(`FLAG{${finaleCase(st.code).p1}`) },
  { ch: 'ctf', id: 'ctf-console', title: 'Knock knock',
    story: `The to-do list mentions a console on UDP port ${CONSOLE_PORT} of this machine. UDP sets up no connection: you send a message and a reply may come back.`,
    goal: 'Talk to the console and find out what it wants.', try: `nc -u 127.0.0.1 ${CONSOLE_PORT}`,
    hint: `\`nc\` sends what you type to a network service and prints what comes back; \`-u\` makes it use UDP. Point it at this machine, \`127.0.0.1\`, and the port. Then type \`help\` and press Enter. Ctrl+C leaves \`nc\`.`,
    learn: 'The console asks two questions about the break-in before it says where the rest of the flag is. Keep `nc` open, or start it again later: the console remembers your progress.',
    par: 1, parTime: 120,
    check: (s) => !!s.ctf?.greeted },
  { ch: 'ctf', id: 'ctf-ip', title: 'Who got in?',
    story: `The intruder never got around to wiping \`${AUTHLOG}\`. It holds every login attempt that day, failed or not.`,
    goal: 'Find the address the intruder logged in from, and give it to the console.',
    try: `grep Failed ${AUTHLOG} | grep -o 'from [0-9.]*' | sort | uniq -c | sort -n; grep Accepted ${AUTHLOG}`,
    hint: 'Lines say `Failed password` or `Accepted password`, then `from` and an address. An intruder guessing passwords fails many times before one works. `grep -o \'from [0-9.]*\'` cuts out just the addresses, and `sort | uniq -c` counts them. Then check which of the busy addresses also got an Accepted line.',
    learn: 'Counting failures per address finds password guessing; an Accepted line from one of those addresses is the break-in. Not every busy address got in: one of them never did.',
    par: 4, parTime: 300,
    check: (s) => (s.ctf?.stage || 0) >= 1 },
  { ch: 'ctf', id: 'ctf-time', title: 'When?',
    goal: 'Tell the console at what time (HH:MM) the intruder logged in.', try: `grep Accepted ${AUTHLOG} | grep 203.0.113.`,
    hint: 'Search the log for the successful login from the address you found. The time is near the start of the line.',
    learn: 'Correct, and the console has pointed at `payload.bin`. Times in logs let investigators line up what happened, and in what order.',
    par: 2, parTime: 150,
    check: (s) => (s.ctf?.stage || 0) >= 2 },
  { ch: 'ctf', id: 'ctf-strings', title: 'Needle in a binary',
    story: '`payload.bin` is not a text file: printing it would fill the screen with junk.',
    goal: 'Pull the second half of the flag out of `payload.bin`.', try: `strings ${STASH}/payload.bin`,
    hint: '`strings` prints only the runs of readable text inside any file.',
    learn: '`strings` is how you peek into programs, memory dumps and other files that were never meant to be read.',
    par: 1, parTime: 120,
    check: (s, mem, st) => s.saw(`${finaleCase(st.code).p2}}`) },
  { ch: 'ctf', id: 'ctf-flag', title: 'Capture the flag',
    goal: 'Put the whole flag, both halves joined, into a file called `flag.txt` in your home.', try: "echo 'FLAG{...}' > ~/flag.txt",
    hint: 'The first half ends where the second begins: join them with nothing in between. Write the file the way you wrote `answer.txt`.',
    learn: 'Flag captured. With nothing but the command line you found an intruder\'s files, read their notes, fixed permissions, decoded text, questioned a network service, worked through a log and searched a binary.',
    paths: ['~/flag.txt'], par: 1, parTime: 120,
    check: (s, mem, st) => s.changed('~/flag.txt') && (s.files['~/flag.txt']?.text || '').includes(finaleCase(st.code).flag),
    nudge: (s) => s.files['~/flag.txt']?.text?.trim() ? '`flag.txt` does not hold the whole flag yet. It starts `FLAG{` and ends with `}`, with both halves in between.' : '' },
];
// --- the story's files, per path -----------------------------------------------
// Each run of a path starts on a freshly booted machine, and gets only the
// files its own story needs: nothing from another path is lying around.
function adaNotes() {
  return [
    { path: '~/welcome.txt', owner: 'user', text:
`Welcome aboard, operator.

I'm Ada. I ran this machine before you. Before I left, I hid the
station's access code somewhere on this system. Find it, and the
machine is yours.

My next note is hidden. Good operators look at everything,
including files whose names start with a dot.
` },
    { path: '~/.ada_note', owner: 'user', text:
`You found a hidden file. Nice.

The access code is in one of the logs under ${STATION}.
There are a lot of them. Don't read them one by one:
learn to search.

-- Ada
` },
  ];
}
function stationLogs(code) {
  const pick = (arr, i) => arr[i % arr.length];
  const events = ['reactor nominal', 'dock 2 sealed', 'coffee machine offline', 'antenna realigned', 'night shift handover',
    'backup completed', 'cargo scan: 14 crates', 'solar array at 97%', 'airlock cycle ok', 'telemetry uplink ok',
    'filter replaced', 'ping from relay: 42 ms'];
  const hide = 7 + (parseInt(code.slice(3, 5), 16) % 17);
  const files = [];
  for (let d = 1; d <= 24; d++) {
    const lines = [];
    for (let h = 0; h < 6; h++) {
      lines.push(`2026-03-${String(d).padStart(2, '0')} ${String(2 + h * 4).padStart(2, '0')}:00 ${pick(events, d * 7 + h * 5)}`);
      if (d === hide && h === 3) lines.push(`2026-03-${String(d).padStart(2, '0')} 13:37 ACCESS CODE: ${code}`);
    }
    files.push({ path: `${STATION}/logs/day-${String(d).padStart(2, '0')}.log`, text: lines.join('\n') + '\n', owner: 'root' });
  }
  files.push({ path: `${STATION}/README`, owner: 'root', text: 'Station logs, one file per day. -- Ada\n' });
  return files;
}
// what a path's run starts with: { files, console } (console: the finale's UDP service)
function pathSetup(id, code) {
  switch (id) {
    case 'hello': return { files: adaNotes() };
    case 'run': return { files: [{ path: '~/projects', owner: 'user', dir: true, mode: 0o755 }] };
    case 'vault': return { files: stationLogs(code) };
    case 'ctf': return { files: finaleFiles(code), console: finaleConsole(code) };
    default: return { files: [] };
  }
}
// --- the finale: a break-in to investigate ---------------------------------------
// Everything is derived from the run's code, so a reboot plants the same case.
function rng(seed) {                       // mulberry32, seeded from a string
  let a = [...seed].reduce((h, c) => Math.imul(h ^ c.charCodeAt(0), 2654435761) >>> 0, 2166136261);
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function finaleCase(code) {
  const r = rng('finale:' + code);
  const pick = (a) => a[Math.floor(r() * a.length)];
  const int = (lo, hi) => lo + Math.floor(r() * (hi - lo + 1));
  const p1 = `${pick(['quiet', 'amber', 'hollow', 'crimson', 'silent', 'frozen', 'gentle', 'rusty'])}_${pick(['lantern', 'harbor', 'signal', 'orbit', 'compass', 'beacon', 'meadow', 'circuit'])}_`;
  const p2 = Array.from({ length: 4 }, () => int(0, 15).toString(16)).join('');
  const ip = `203.0.113.${int(20, 240)}`;
  let decoy;
  do decoy = `198.51.100.${int(20, 240)}`; while (decoy === ip);
  const h = int(1, 4), m = int(0, 59), sec = int(0, 59);
  const time = `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
  return { r, int, pick, p1, p2, flag: `FLAG{${p1}${p2}}`, ip, decoy, time, sec };
}
const rot13 = (s) => s.replace(/[a-z]/gi, (c) => String.fromCharCode((c <= 'Z' ? 65 : 97) + (c.toUpperCase().charCodeAt(0) - 52) % 26));

// A day of ssh logins: staff from the office, typos, a scan that never got
// in (the decoy), and the intruder: many failures, then one success.
function authLog(c) {
  const ev = [];
  const at = (hh, mm, ss) => hh * 3600 + mm * 60 + ss;
  const office = { ada: '10.0.2.10', bob: '10.0.2.11', carol: '10.0.2.12' };
  for (const [who, ip] of Object.entries(office)) {
    for (let i = 0; i < 8; i++) {
      const t = at(c.int(7, 18), c.int(0, 59), c.int(0, 59));
      if (c.r() < 0.25) ev.push({ t: t - c.int(5, 20), line: `Failed password for ${who} from ${ip} port ${c.int(40000, 60000)} ssh2` });
      ev.push({ t, line: `Accepted password for ${who} from ${ip} port ${c.int(40000, 60000)} ssh2` });
    }
  }
  const guesses = ['root', 'admin', 'test', 'oracle', 'guest', 'ubuntu', 'pi', 'backup', 'user', 'ftp'];
  const brute = (ip, start, n) => {
    for (let i = 0; i < n; i++) {
      const name = c.pick(guesses);
      const invalid = !['root', 'backup', 'user'].includes(name);
      ev.push({ t: start + i * c.int(2, 9), line: `Failed password for ${invalid ? 'invalid user ' : ''}${name} from ${ip} port ${c.int(40000, 60000)} ssh2` });
    }
  };
  const [ih, im] = c.time.split(':').map(Number);
  const tIn = at(ih, im, c.sec);
  brute(c.decoy, at(c.int(19, 22), c.int(0, 59), 0), c.int(45, 60));
  brute(c.ip, tIn - 300, 30);
  ev.push({ t: tIn, line: `Accepted password for backup from ${c.ip} port ${c.int(40000, 60000)} ssh2` });
  for (let i = 0; i < 25; i++) ev.push({ t: at(c.int(0, 23), c.int(0, 59), c.int(0, 59)), line: `Connection closed by ${c.pick(Object.values(office))} port ${c.int(40000, 60000)} [preauth]` });
  ev.sort((a, b) => a.t - b.t);
  const stamp = (t) => `Mar 14 ${[Math.floor(t / 3600), Math.floor(t / 60) % 60, t % 60].map(n => String(n).padStart(2, '0')).join(':')}`;
  return ev.map(e => `${stamp(e.t)} station sshd[${c.int(1000, 9999)}]: ${e.line}`).join('\n') + '\n';
}

// Binary noise with the second half buried in it as the only long run of text.
function payload(c) {
  const bytes = [];
  // noise is non-printable bytes with a few scraps of 1-3 printable ones,
  // too short for strings, so the planted texts are the only runs it finds
  const noise = (n) => {
    for (let i = 0; i < n; i++) {
      if (c.r() < 0.06) { for (let j = c.int(1, 3); j > 0; j--) bytes.push(c.int(33, 126)); }
      const b = c.int(0, 160);
      bytes.push(b < 32 ? b : b + 95);              // 0-31 or 127-255
    }
  };
  const text = (s) => { for (const ch of s) bytes.push(ch.charCodeAt(0)); bytes.push(0); };
  bytes.push(0x7f); text('ELF'); noise(700);
  text('libc.so.6'); text('GLIBC_2.34'); noise(500);
  text(`second half: ${c.p2}}`); noise(800);
  return btoa(String.fromCharCode(...bytes));
}

function finaleFiles(code) {
  const c = finaleCase(code);
  const owner = 1337;
  return [
    { path: `${STASH}/todo.txt`, owner, mode: 0o644, text:
`- get in. they never changed the backup account's password
- copy the flag before anyone notices
- split it. first half into the user's cache, scrambled
- second half: answer the console (udp ${CONSOLE_PORT}, this box) and it tells you where
- wipe ${AUTHLOG}   <-- TODO, ran out of time
` },
    { path: `${STASH}/.ash_history`, owner, mode: 0o644, text:
`id
cd /var/tmp
mkdir .m
mkdir -p ~user/.cache/.m
tr 'A-Za-z' 'N-ZA-Mn-za-m' < half1 > ~user/.cache/.m/half1.txt
chmod 600 ~user/.cache/.m
rm half1
nc -u 127.0.0.1 ${CONSOLE_PORT}
` },
    { path: `${STASH}/payload.bin`, owner, mode: 0o644, b64: payload(c) },
    { path: STASH, owner, dir: true, mode: 0o755 },
    { path: AUTHLOG, owner: 0, mode: 0o644, text: authLog(c) },
    { path: '~/.cache/.m/half1.txt', owner: 'user', keep: true, text: rot13(`FLAG{${c.p1}`) + '\n' },
    { path: '~/.cache/.m/README', owner: 'user', keep: true, text: 'half of it is here, scrambled the usual way.\nthe console has the rest. -- m\n' },
    { path: '~/.cache/.m', owner: 'user', dir: true, keep: true, mode: 0o600 },
  ];
}
const finaleConsole = (code) => { const c = finaleCase(code); return { port: CONSOLE_PORT, ip: c.ip, time: c.time, evidence: `${STASH}/payload.bin` }; };

// --- helpers -----------------------------------------------------------------
const esc = (s) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const rich = (s) => esc(s).replace(/`([^`]+)`/g, '<code>$1</code>').replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>');
function commands(lines) {
  return lines.flatMap(l => l.split(/\s*(?:&&|\|\||;|\|)\s*/)).map(s => s.trim()).filter(Boolean).map((s) => {
    const w = s.split(/\s+/);
    return { name: w[0], args: w.slice(1).join(' ') };
  });
}
// Lines in `cur` that were not in `prev`. The history file is trimmed from
// the front once it is full, so line counts alone are not enough.
function newLines(prev, cur) {
  if (!prev.length) return cur;
  for (let j = cur.length; j > 0; j--) {
    const n = Math.min(j, prev.length, 8);
    let ok = true;
    for (let t = 0; t < n && ok; t++) ok = cur[j - 1 - t] === prev[prev.length - 1 - t];
    if (ok) return cur.slice(j);
  }
  return cur;
}
const newCode = () => 'NX-' + Array.from(crypto.getRandomValues(new Uint8Array(3)), b => b.toString(16).padStart(2, '0')).join('').toUpperCase().replace(/^(.{4})/, '$1-');


// --- scoring -------------------------------------------------------------------
// A path is scored once, when a run of it is finished, against the sum of
// its quests' pars: up to 50 points for commands (falling to nothing at three
// times par) and up to 50 for time (full within par, nothing at four times
// par). Skipped paths score nothing.
const parOfQuest = (q) => ({ cmds: q.par || 1, secs: q.parTime || (trackById(q.ch).basic ? 30 : 45) });
const parOfPath = (id) => questsOf(id).reduce((p, q) => {
  const x = parOfQuest(q);
  return { cmds: p.cmds + x.cmds, secs: p.secs + x.secs };
}, { cmds: 0, secs: 0 });
function scoreOf(id, cmds, secs) {
  const par = parOfPath(id);
  const c = Math.max(0, Math.round(50 * (1 - Math.max(0, cmds - par.cmds) / (2 * par.cmds))));
  const t = secs <= par.secs ? 50 : Math.max(0, Math.round(50 * (1 - (secs - par.secs) / (3 * par.secs))));
  return c + t;
}
const clock = (secs) => `${Math.floor(secs / 60)}:${String(Math.floor(secs % 60)).padStart(2, '0')}`;
// a shell prompt line, "user@training:~$ ls": what was typed, not what was shown
const PROMPT = /^[\w.-]+@[\w.-]+:\S*[#$](\s|$)/;
const reEsc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
// how a result was earned: "2 commands · 0:41"
const usage = (cmds, secs) => `<span class="t-use" title="Commands typed and time taken">${plural(cmds, 'command')} · ${clock(secs)}</span>`;

// --- the panel ---------------------------------------------------------------
// api: { show(on), reset(), probe(paths) -> Promise, plant(files), ctf(config),
//        mark(), screen(), send(text), focus(), toast(text, kind) }
// The quests run on their own machine; show(on) puts it (or the main one) on
// screen and reset() reboots it, which every run of a path starts with.
const trackById = (id) => CHAPTERS.find(t => t.id === id);
const questsOf = (id) => QUESTS.filter(q => q.ch === id);
const MAP_X = [17, 50, 83], MAP_TOP = 38, MAP_ROW = 104, NODE_R = 23;

export function createCampaign(panel, toggle, api) {
  let st = load();
  // The path being played: { path, code, idx, cmds, secs, state }. state goes
  // 'resetting' (machine rebooting) -> 'booting' (waiting for the login) ->
  // 'playing'. code is new for every run, so replays are new puzzles.
  let run = null;
  // the quest in progress: what was typed since it began, and its scratch space
  let lines = [], mem = {}, nudge = '';
  let prevHist = null, busy = false, justDone = null, finished = null, timer = null, lastTick = 0, expectReset = false;

  function load() {
    try {
      const s = JSON.parse(localStorage.getItem(KEY));
      if (s && s.paths && Array.isArray(s.skipped)) return { ...s, view: s.view === 'quest' ? 'path' : s.view };
    } catch {}
    return { on: false, paths: {}, skipped: [], track: null, view: 'map' };
  }
  const save = () => localStorage.setItem(KEY, JSON.stringify(st));
  const pathDone = (id) => !!st.paths[id] || st.skipped.includes(id);
  const trackOpen = (t) => t.requires.every(pathDone);
  const doneCount = () => CHAPTERS.filter(t => pathDone(t.id)).length;
  const results = () => Object.values(st.paths);
  const totalScore = () => results().reduce((n, r) => n + r.score, 0);
  const totalUse = () => usage(results().reduce((n, r) => n + r.cmds, 0), results().reduce((n, r) => n + r.secs, 0));
  const quest = () => run?.state === 'playing' ? questsOf(run.path)[run.idx] : null;
  // a new quest: nothing typed, nothing on screen yet
  const fresh = () => { lines = []; mem = {}; nudge = ''; api.mark(); };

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
    if (quest() && st.view === 'quest' && document.visibilityState === 'visible') run.secs += Math.min(now - lastTick, 3000) / 1000;
    lastTick = now;
    const live = panel.querySelector('.t-live-time');
    if (live && run) live.textContent = clock(run.secs);
    if (Math.floor(now / 1500) !== Math.floor((now - 1000) / 1500)) check();
  }

  // --- runs ----------------------------------------------------------------------
  function startRun(id) {
    const t = trackById(id);
    if (!t || !trackOpen(t)) return;
    run = { path: id, code: newCode(), idx: 0, cmds: 0, secs: 0, state: 'resetting' };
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
  // the fresh machine is up and logged in: give it this path's story, start the clock
  function begin(s) {
    const setup = pathSetup(run.path, run.code);
    api.plant(setup.files);
    if (setup.console) api.ctf(setup.console);
    run.state = 'playing';
    prevHist = s.history;
    fresh();
    lastTick = performance.now();
    render();
  }
  // s: the probe that showed the quest done; it is also where the next one starts from
  function questDone(q, s) {
    run.cmds += lines.length;
    justDone = q;
    run.idx++;
    if (run.idx >= questsOf(run.path).length) { finishRun(); return; }
    fresh();
    mem.base = { cwd: s.cwd, files: s.files };
    api.toast(`Quest complete: ${q.title}`);
  }
  function finishRun() {
    const id = run.path, t = trackById(id);
    const cmds = run.cmds, secs = Math.round(run.secs), score = scoreOf(id, cmds, secs);
    const prev = st.paths[id];
    st.paths[id] = !prev || score > prev.score ? { score, cmds, secs, plays: (prev?.plays || 0) + 1 } : { ...prev, plays: prev.plays + 1 };
    st.skipped = st.skipped.filter(x => x !== id);
    finished = { id, score, cmds, secs, best: prev ? (score > prev.score ? 'new best' : `best ${prev.score}`) : '' };
    run = null;
    st.view = prev ? 'path' : 'map';
    const opened = CHAPTERS.filter(x => x.requires.includes(id) && trackOpen(x) && !pathDone(x.id));
    api.toast(!prev && CHAPTERS.every(x => pathDone(x.id)) ? 'Training complete. The machine is yours.'
      : `${t.title}: ${score} points` + (opened.length ? ` · ${plural(opened.length, 'new path')} open` : ''));
    save();
  }
  function skipPath(id) {
    const t = trackById(id);
    if (!t.basic || !trackOpen(t) || pathDone(id)) return;
    st.skipped.push(id);
    if (run?.path === id) run = null;
    justDone = null; finished = null; st.view = 'map'; save(); render();
  }

  async function check() {
    if (!st.on || busy || !run) return;
    busy = true;
    try {
      const q0 = quest();
      // also look at the next quest's files, to know where it starts from
      const after = q0 && questsOf(run.path)[run.idx + 1];
      const s = await api.probe([...new Set([...(q0?.paths || []), ...(after?.paths || [])])]);
      if (!run || !s?.ready) return;
      if (run.state === 'booting') { begin(s); return; }
      if (run.state !== 'playing') return;
      const typed = newLines(prevHist ?? s.history, s.history);
      prevHist = s.history;
      const q = quest();
      if (!q || q !== q0) return;             // the run moved on while we looked
      lines.push(...typed);
      mem.base ??= { cwd: s.cwd, files: s.files };          // how things stood when the quest began
      const v = view(s);
      if (!q.check(v, mem, run)) {
        const n = q.nudge?.(v) || '';
        if (n !== nudge) { nudge = n; render(); }
        const live = panel.querySelector('.t-live-cmds');
        if (live) live.textContent = plural(run.cmds + lines.length, 'command');
        return;
      }
      questDone(q, s); render(true);
    } finally { busy = false; }
  }

  // What a check gets to judge by. Quests are judged by results: what the
  // terminal showed (out), where the shell is (cwd) and what the files hold,
  // compared with how things stood when the quest began (cwd0, f0). The
  // commands typed (lines, ran) count toward the score, and serve only as a
  // fallback in a few checks.
  function view(s) {
    const cmds = commands(lines);
    // out: everything shown; blocks: the output of each command on its own
    const blocks = [[]];
    for (const l of api.screen()) {
      if (PROMPT.test(l)) blocks.push([]);
      else blocks[blocks.length - 1].push(l.trimEnd());
    }
    const out = blocks.flat();
    const f0 = mem.base.files;
    const has = (ls, m) => ls.some(l => typeof m === 'string' ? l.includes(m) : m.test(l));
    return { ...s, lines, out, cwd0: mem.base.cwd, f0,
      // one command's output shows all of `yes` and none of `no`
      block: (yes, no = []) => blocks.some(b => yes.every(m => has(b, m)) && !no.some(m => has(b, m))),
      ran: (name, re) => cmds.some(c => (c.name === name || c.name.endsWith('/' + name)) && (!re || re.test(c.args))),
      saw: (m) => has(out, m),
      line: (text) => !!text && out.some(l => l.trim() === text),
      // read: most of the file's lines appeared on screen, whatever printed them
      shown: (p, part = 0.6) => {
        const want = (s.files[p]?.text || '').split('\n').map(l => l.trim()).filter(Boolean);
        const seen = new Set(out.map(l => l.trim()));
        return want.length > 0 && want.filter(l => seen.has(l)).length >= Math.ceil(want.length * part);
      },
      // made during this quest (a new file, or a new one in its place)
      created: (p) => !!s.files[p] && (!f0[p] || f0[p].ino !== s.files[p].ino),
      // made or modified during this quest
      changed: (p) => { const a = f0[p], b = s.files[p]; return !!b && (!a || a.ino !== b.ino || a.mtime !== b.mtime || a.mode !== b.mode); },
    };
  }

  // --- rendering ---------------------------------------------------------------
  function mapHtml() {
    const rows = Math.max(...CHAPTERS.map(t => t.row)) + 1;
    const h = MAP_TOP * 2 + (rows - 1) * MAP_ROW + 12;
    const pos = (t) => ({ x: MAP_X[t.col], y: MAP_TOP + t.row * MAP_ROW });
    let edges = '';
    for (const t of CHAPTERS) for (const r of t.requires) {
      const a = pos(trackById(r)), b = pos(t), ym = (a.y + b.y) / 2;
      const cls = pathDone(t.id) ? 'done' : pathDone(r) ? 'open' : '';
      // start below the label (two lines for long titles), end above the circle
      const below = NODE_R + (trackById(r).title.length > 14 ? 40 : 26);
      edges += `<path class="${cls}" d="M${a.x} ${a.y + below} C${a.x} ${ym + 13} ${b.x} ${ym} ${b.x} ${b.y - NODE_R - 4}" vector-effect="non-scaling-stroke"/>`;
    }
    const nodes = CHAPTERS.map((t) => {
      const n = questsOf(t.id).length;
      const state = run?.path === t.id ? 'active' : pathDone(t.id) ? 'done' : trackOpen(t) ? 'open' : 'locked';
      const p = state === 'active' ? run.idx / n : pathDone(t.id) ? 1 : 0;
      const need = t.requires.filter(r => !pathDone(r)).map(r => trackById(r).title).join(' and ');
      const r = st.paths[t.id];
      const tip = state === 'locked' ? `Locked: finish ${need} first`
        : state === 'active' ? `Playing: quest ${run.idx + 1} of ${n}`
        : r ? `Best: ${r.score} points · replay it` : st.skipped.includes(t.id) ? 'Skipped · play it any time' : t.blurb;
      const { x, y } = pos(t);
      const badge = pathDone(t.id) ? '<i class="t-badge">✓</i>' : state === 'locked' ? '<i class="t-badge"><svg class="i"><use href="#i-lock"/></svg></i>' : '';
      return `<button class="t-node ${state}" data-path="${t.id}" style="left:${x}%;top:${y}px;--p:${p}"
        title="${esc(tip)}" aria-label="${esc(t.title)}: ${esc(tip)}"${state === 'locked' ? ' aria-disabled="true"' : ''}>
        <span class="t-ring"><svg class="i"><use href="#i-t-${t.icon}"/></svg>${badge}</span>
        <span class="t-nlabel">${esc(t.title)}</span></button>`;
    }).join('');
    return `<div class="t-map" style="height:${h}px">
      <svg class="t-edges" viewBox="0 0 100 ${h}" preserveAspectRatio="none" aria-hidden="true">${edges}</svg>${nodes}</div>`;
  }

  function mapView() {
    const all = CHAPTERS.every(t => pathDone(t.id));
    const open = CHAPTERS.filter(t => trackOpen(t) && !pathDone(t.id) && run?.path !== t.id);
    let h = '';
    if (all) {
      h += `<section class="t-quest t-final"><h2>You did it.</h2>
        <p class="t-story">Every path is done, and the flag is captured. You can move around, read, create and delete files,
        search inside and for files, connect commands with pipes, check the network, edit text in vi, stop programs,
        act as root, write a script, and put all of it together to investigate a break-in.</p>
        <p class="t-story">Chase a better score: open any path on the map and replay it. Every run is a new puzzle.</p></section>`;
    } else if (!doneCount()) {
      h += `<p class="t-intro">Each path on this map teaches a handful of commands and is played in one go, on a freshly started machine.
        Start at the top; where the road forks, choose the path you like. Some paths open only when others are done.
        Already know the basics? Open a basic path and skip it.</p>`;
    } else {
      h += `<p class="t-intro">${open.length > 1 ? 'The road forks. Choose your next path.' : open.length ? 'Your next path is open.' : ''}
        Open any finished path to replay it.</p>`;
    }
    if (results().length) h += `<div class="t-score"><b>${totalScore()}</b> points · ${totalUse()}</div>`;
    h += mapHtml();
    const choices = [...(run ? [trackById(run.path)] : []), ...open];
    if (choices.length) {
      h += '<div class="t-choices">' + choices.map((t) => {
        const going = run?.path === t.id;
        return `<button class="t-choice" ${going ? 'data-resume="1"' : `data-start="${t.id}"`}>
          <span class="t-cicon"><svg class="i"><use href="#i-t-${t.icon}"/></svg></span>
          <span class="t-ctext"><b>${esc(t.title)}</b><span>${going ? 'In progress: back to the quest.' : esc(t.blurb)}</span></span>
          <span class="t-cmeta">${going ? `${run.idx}/${questsOf(t.id).length}` : plural(questsOf(t.id).length, 'quest')}</span></button>`;
      }).join('') + '</div>';
    }
    return h;
  }

  function pathView() {
    const t = trackById(st.track), qs = questsOf(t.id), r = st.paths[t.id], par = parOfPath(t.id);
    const going = run?.path === t.id, skipped = st.skipped.includes(t.id);
    const best = r ? `<div class="t-score">Best: <b>${r.score}</b> points · ${usage(r.cmds, r.secs)} · played ${r.plays}×</div>`
      : skipped ? '<div class="t-score">Skipped. Play it any time; it scores once you finish it.</div>' : '';
    return `<section class="t-path">
      <div class="t-step">${t.basic ? 'Basics' : 'Path'} · ${plural(qs.length, 'quest')} · par ${plural(par.cmds, 'command')} in ${clock(par.secs)}</div>
      <h2>${esc(t.title)}</h2><p class="t-story">${esc(t.blurb)}</p>
      ${best}
      <p class="t-intro">A run starts the training machine afresh, with only this path's story on it, and is scored when its last quest is done.</p>
      <div class="t-actions">
        ${going ? '<button class="btn primary" data-resume="1">Back to the quest</button>'
          : trackOpen(t) ? `<button class="btn primary" data-start="${t.id}">${r || skipped ? 'Replay' : 'Start'}</button>` : ''}
        ${t.basic && !pathDone(t.id) && trackOpen(t) ? '<button class="btn t-skippath">I know these: skip the path</button>' : ''}
      </div></section>
      <ol class="t-qlist">${qs.map((q, i) => {
        const state = going ? (i < run.idx ? 'ok' : i === run.idx ? 'now' : '') : '';
        return `<li class="${state}"><span class="t-qt">${esc(q.title)}</span></li>`;
      }).join('')}</ol>`;
  }

  function questView() {
    const t = trackById(run.path), qs = questsOf(run.path), par = parOfPath(run.path);
    if (run.state !== 'playing') {
      return `<section class="t-quest"><div class="t-step">${esc(t.title)}</div><h2>Preparing a fresh machine</h2>
        <p class="t-story">The training machine is restarting, so this run begins on a clean system with only this path's story on it.
        The first quest appears once it has logged in.</p></section>`;
    }
    const q = qs[run.idx];
    return `<section class="t-quest">
        <div class="t-step">Quest ${run.idx + 1} of ${qs.length}</div>
        <h2>${esc(q.title)}</h2>
        ${q.story ? `<p class="t-story">${rich(q.story)}</p>` : ''}
        <div class="t-goal"><span>Goal</span>${rich(q.goal)}</div>
        ${nudge ? `<p class="t-nudge">${rich(nudge)}</p>` : ''}
        ${t.basic ? `<div class="t-try"><code>${esc(q.try)}</code><button class="btn t-type" title="Put this on the command line; you press Enter">Type it</button></div>` : ''}
        <div class="t-live" title="This run so far, against the path's par">
          <span><svg class="i"><use href="#i-t-prompt"/></svg><span class="t-live-cmds">${plural(run.cmds + lines.length, 'command')}</span></span>
          <span><svg class="i"><use href="#i-clock"/></svg><span class="t-live-time">${clock(run.secs)}</span></span>
          <span class="t-par">path par ${par.cmds} · ${clock(par.secs)}</span>
        </div>
        <details class="t-hint"><summary>Hint</summary><p>${rich(q.hint)}</p></details>
        ${t.basic ? '' : `<details class="t-hint t-answer"><summary>Show the answer</summary>
          <div class="t-try"><code>${esc(q.try)}</code><button class="btn t-type" title="Put this on the command line; you press Enter">Type it</button></div></details>`}
      </section>
      <ol class="t-list">${qs.map((x, i) => `<li class="${i < run.idx ? 'ok' : i === run.idx ? 'now' : ''}">${esc(x.title)}</li>`).join('')}</ol>`;
  }

  function render(flash = false) {
    if (st.view === 'quest' && !run) st.view = st.track ? 'path' : 'map';
    if (st.view === 'path' && !st.track) st.view = 'map';
    const t = st.track && trackById(st.track);
    const total = CHAPTERS.length;
    let h = `<div class="t-head">
      <div class="t-titles"><div class="t-kicker">Operator training</div>
      <div class="t-ch">${st.view === 'map' ? 'Training map' : esc(t.title)}</div></div>
      <span class="t-count" title="Paths done">${doneCount()}/${total}</span>
      ${st.view !== 'map' ? '<button class="btn icon t-mapbtn" title="Back to the map" aria-label="Map"><svg class="i"><use href="#i-map"/></svg></button>' : ''}
      <button class="btn icon t-fold" title="Show or hide" aria-label="Show or hide the panel"><svg class="i"><use href="#i-chev"/></svg></button>
      <button class="btn icon t-close" title="Leave training (progress is kept)" aria-label="Leave training"><svg class="i"><use href="#i-x"/></svg></button>
    </div>
    <div class="t-bar"><i style="width:${(doneCount() / total * 100).toFixed(1)}%"></i></div>
    <div class="t-body">`;
    if (finished && st.view !== 'quest') {
      const f = finished;
      h += `<div class="t-done${flash ? ' flash' : ''}">
        <div class="t-dhead"><b>✓ ${esc(trackById(f.id).title)}</b><span class="t-pts">${f.score} pts</span></div>
        <div class="t-dmeta">${plural(f.cmds, 'command')} · ${clock(f.secs)}${f.best ? ` · ${f.best}` : ''}</div>
        ${justDone ? `<p>${rich(justDone.learn)}</p>` : ''}</div>`;
    } else if (justDone && st.view === 'quest') {
      h += `<div class="t-done${flash ? ' flash' : ''}"><div class="t-dhead"><b>✓ ${esc(justDone.title)}</b></div><p>${rich(justDone.learn)}</p></div>`;
    }
    h += st.view === 'map' ? mapView() : st.view === 'path' ? pathView() : questView();
    h += `<div class="t-foot">${st.view === 'quest' ? '<button class="t-link t-restartrun">Restart this path</button>' : '<span></span>'}
      <button class="t-link t-restart">Start over</button></div></div>`;
    panel.innerHTML = h;

    const on = (sel, fn) => panel.querySelectorAll(sel).forEach(el => el.addEventListener('click', () => fn(el)));
    const q = quest();
    on('.t-close', () => setOn(false));
    on('.t-fold', () => panel.classList.toggle('folded'));
    on('.t-mapbtn', () => { st.view = 'map'; save(); render(); });
    on('.t-type', () => { api.send(q.try); api.focus(); });
    on('.t-skippath', () => skipPath(st.track));
    on('[data-start]', (el) => startRun(el.dataset.start));
    on('[data-resume]', () => { st.track = run.path; st.view = 'quest'; save(); render(); api.focus(); });
    on('.t-restartrun', () => { if (confirm('Restart this path? The machine starts afresh and the run begins again.')) startRun(run.path); });
    on('[data-path]', (el) => {
      const tr = trackById(el.dataset.path);
      if (!trackOpen(tr) && run?.path !== tr.id) {
        api.toast(`Finish ${tr.requires.filter(r => !pathDone(r)).map(r => trackById(r).title).join(' and ')} first`);
        return;
      }
      st.track = tr.id; st.view = 'path'; finished = null; save(); render();
    });
    on('.t-restart', () => {
      if (!confirm('Start the training over? All paths and scores are reset.')) return;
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
      if (run) stopRun('The training machine was restarted, so this run stopped. Start the path again.');
    },
    poke() { if (st.on && run) { clearTimeout(this._t); this._t = setTimeout(check, 250); } },
  };
}
