import { reEsc, word } from '../../lib.js';

export default {
  id: 'power', title: 'Power tools', icon: 'search', tier: 2, requires: ['around'],
  blurb: 'Get help, search inside files and chain commands together.',
  skills: ['ask a command for help', 'search inside files and for files', 'connect commands with pipes'],
  quests: [
    { id: 'help', title: 'Ask for help',
      intro: 'Commands can describe their own options.',
      goal: 'Get the list-files command to describe its own options.', try: 'ls --help',
      hints: ['Almost every command understands the option `--help`.'],
      learn: '`--help` lists a command\'s options. Every command here is part of BusyBox; `busybox --help` lists them all.',
      check: (s) => s.saw(/Usage: ls\b/) },
    { id: 'grep', title: 'Search inside files',
      intro: '`/etc/passwd` lists every account on the system, one per line.',
      goal: 'Show only the line about your account in `/etc/passwd`.', try: 'grep user /etc/passwd',
      hints: ['`grep` prints only the lines of a file that contain a word: the word first, then the file.'],
      learn: '`grep` finds lines that match. The fields are separated by `:`: name, password placeholder, user number, group, comment, home and shell.',
      // result: your account's line, and not the whole file (root's line is the first one)
      check: (s) => s.block([new RegExp(`^${reEsc(s.user)}:[^:]*:\\d+:`)], [/^root:[^:]*:0:/]) },
    { id: 'pipe', title: 'Connect commands',
      intro: 'The output of one command can be fed straight into another.',
      goal: 'Count how many programs are in `/bin`, without counting by hand.', try: 'ls /bin | wc -l',
      hints: ['`wc -l` counts lines. The `|` key (a pipe) sends one command\'s output into the next.'],
      learn: 'Pipes let small commands work together. That is the core idea of the Linux command line.',
      // result: the number itself (find also counts /bin, hence the + 1)
      paths: ['/bin'], check: (s) => {
        const n = s.files['/bin']?.names?.length;
        return !!n && s.out.some(l => /^\s*\d+\s*$/.test(l) && [n, n + 1].includes(Number(l)));
      } },
    { id: 'find', title: 'Find files by name',
      goal: 'List every file under `/etc` whose name ends in `.conf`.', try: 'find /etc -name "*.conf"',
      hints: ['`find` takes where to look, then a test such as `-name`. A `*` in the name matches anything.'],
      learn: '`find` walks through directories and prints the paths that match. `*` is a wildcard: `*.conf` means "anything ending in .conf".',
      // result: one listing naming every .conf file directly in /etc and none of
      // the others, however it was made (find, ls with a wildcard, ls | grep ...)
      paths: ['/etc'], check: (s) => {
        const names = s.files['/etc']?.names || [];
        const confs = names.filter(n => n.endsWith('.conf'));
        return confs.length > 0 && s.block(confs.map(word), names.filter(n => !n.endsWith('.conf')).map(word));
      } },
  ],
};
