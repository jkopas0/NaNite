import { reEsc, word } from '../../lib.js';

export default {
  id: 'hello', title: 'Hello, machine', icon: 'prompt', tier: 1, requires: [],
  blurb: 'Your first commands: who you are, where you are, what is here.',
  skills: ['run a command and read its answer', 'list files, hidden ones too', 'print a file'],
  setup: () => ({ files: [
    { path: '~/welcome.txt', owner: 'user', text:
`Welcome to the training machine.

This file was printed with cat. There is also a hidden
file in this directory: its name starts with a dot.
` },
    { path: '~/.note', owner: 'user', text:
`This is a hidden file.

ls skips names that start with a dot; ls -a shows them.
` },
  ] }),
  quests: [
    { id: 'whoami', title: 'Say hello',
      intro: 'The big box is a terminal. Instead of clicking, you type a command and press Enter, and the machine answers. Every quest here checks itself: just do it in the terminal.',
      goal: 'Ask the machine who you are.', try: 'whoami',
      hints: ['Click in the terminal, type `whoami` and press Enter.'],
      learn: 'A command is a word you type and run with Enter. `whoami` printed your user name: **user**.',
      // results: your user name on a line of its own, or id's "uid=1001(user)"
      check: (s) => s.line(s.user) || s.saw(new RegExp(`uid=\\d+\\(${reEsc(s.user)}\\)`)) },
    { id: 'pwd', title: 'Where am I?',
      intro: 'The terminal is always "standing" in one folder, called the working directory. Linux calls folders directories.',
      goal: 'Print the directory you are in.', try: 'pwd',
      hints: ['`pwd` stands for "print working directory".'],
      learn: 'You are in `/home/user`, your home directory. Paths start at `/`, the top of everything, and each `/` goes one directory deeper. `~` is a shortcut for your home.',
      check: (s) => s.line(s.cwd) || s.line(s.home) },
    { id: 'ls', title: 'Look around',
      goal: 'List the files in this directory.', try: 'ls',
      hints: ['`ls` is short for "list".'],
      learn: '`ls` lists what is in the current directory. There is a file called `welcome.txt`.',
      check: (s) => s.saw(word('welcome.txt')) },
    { id: 'cat-welcome', title: 'A note for you',
      intro: 'Text files can be printed straight into the terminal.',
      goal: 'Read `welcome.txt`.', try: 'cat welcome.txt',
      hints: ['Type `cat` followed by a space and the file name. Tip: type `cat wel` and press Tab, and the terminal completes the name for you.'],
      learn: '`cat` prints a file. Most commands take arguments: extra words after the command that say what to work on.',
      paths: ['~/welcome.txt'], check: (s) => s.shown('~/welcome.txt') },
    { id: 'ls-a', title: 'Hidden things',
      intro: 'Files whose names start with a dot are hidden. Plain `ls` skips them.',
      goal: 'List all files, hidden ones included.', try: 'ls -a',
      hints: ['Options change how a command behaves. They start with a dash: `ls -a` means "ls, all files".'],
      learn: 'Options like `-a` start with a dash. Files whose names start with `.` are hidden; they usually hold settings. There is one called `.note`.',
      check: (s) => s.saw(word('.note')) },
    { id: 'cat-note', title: 'The hidden note',
      intro: 'Hidden or not, a file is a file.',
      goal: 'Read `.note`.', try: 'cat .note',
      hints: ['Same as before: `cat` and the file name, dot included.'],
      learn: 'Hidden files are read like any other. Next: moving around.',
      paths: ['~/.note'], check: (s) => s.shown('~/.note') },
  ],
};
