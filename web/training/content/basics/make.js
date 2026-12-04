// From here on the card says what to do, never how: the tool is in the
// hint and the full command is behind "Show the answer".
export default {
  id: 'make', title: 'Making things', icon: 'folder', tier: 2, requires: ['around'],
  blurb: 'Create, write, copy, rename and delete files.',
  skills: ['create, copy, rename and delete files', 'write into files with > and >>'],
  quests: [
    { id: 'mkdir', title: 'A place for your work',
      goal: 'Create a directory called `projects` in your home.', try: 'mkdir projects',
      hints: ['The command is `mkdir`, short for "make directory". Give it the new name.'],
      learn: '`mkdir` made a new directory. Linux names are case-sensitive: `projects` and `Projects` are different.',
      paths: ['~/projects'], check: (s) => s.files['~/projects']?.type === 'dir' && s.created('~/projects') },
    { id: 'cd-projects', title: 'Step inside',
      goal: 'Make your new `projects` directory your working directory.', try: 'cd projects',
      hints: ['You already know how to change directories.'],
      learn: 'You are in `~/projects`. Everything you make next lands here.',
      check: (s) => { const p = s.home.replace(/\/$/, '') + '/projects'; return s.cwd === p && s.cwd0 !== p; } },
    { id: 'touch', title: 'An empty page',
      goal: 'Create an empty file called `notes.txt` in `~/projects`.', try: 'touch notes.txt',
      hints: ['`touch` creates an empty file if it does not exist yet.'],
      learn: '`touch` made an empty file. Check with `ls`.',
      paths: ['~/projects/notes.txt'], check: (s) => s.files['~/projects/notes.txt']?.type === 'file' && s.changed('~/projects/notes.txt') },
    { id: 'redirect', title: 'Write it down',
      intro: 'Any command that prints to the screen can print into a file instead.',
      goal: 'Put a line of text of your choice into `notes.txt`, replacing whatever is in it.', try: 'echo "Day 1: I learned the basics" > notes.txt',
      hints: ['`echo` prints the text you give it. Put `>` and a file name after it to send that text into the file.'],
      learn: '`>` sends output into a file and replaces what was there. Careful: it does not ask first.',
      paths: ['~/projects/notes.txt'],
      // result: new text in the file, and the old text gone rather than added to
      check: (s) => {
        const p = '~/projects/notes.txt', a = s.f0[p]?.text || '', b = s.files[p]?.text || '';
        return s.changed(p) && b.trim() !== '' && !(a.trim() && b !== a && b.startsWith(a));
      } },
    { id: 'append', title: 'Add another line',
      goal: 'Add a second line to `notes.txt` without erasing the first.', try: 'echo "Day 2: making files" >> notes.txt',
      hints: ['A single `>` replaces the file. There is a double version that adds to the end.'],
      learn: '`>>` appends; `>` overwrites. Run `cat notes.txt` to see both lines.',
      paths: ['~/projects/notes.txt'],
      // result: the old text still first, with more lines after it
      check: (s) => {
        const p = '~/projects/notes.txt', a = s.f0[p]?.text || '', b = s.files[p]?.text || '';
        const n = (t) => t.trim() ? t.trim().split('\n').length : 0;
        return a.trim() ? b.startsWith(a) && n(b) > n(a) : s.changed(p) && n(b) >= 2;
      } },
    { id: 'cp', title: 'Make a copy',
      goal: 'Make a copy of `notes.txt` called `backup.txt`.', try: 'cp notes.txt backup.txt',
      hints: ['The copy command is `cp`. It takes the original first, then the new name.'],
      learn: '`cp source destination` copies. The original stays as it was.',
      paths: ['~/projects/notes.txt', '~/projects/backup.txt'],
      check: (s) => { const b = s.files['~/projects/backup.txt']; return b?.type === 'file' && s.changed('~/projects/backup.txt') && b.text === s.files['~/projects/notes.txt']?.text; } },
    { id: 'mv', title: 'Rename it',
      goal: 'Rename `backup.txt` to `old.txt`.', try: 'mv backup.txt old.txt',
      hints: ['Linux has no separate rename: you move the file to a new name with `mv`. (Replaying? Make `backup.txt` again first.)'],
      learn: '`mv` moves or renames. `mv old.txt ~/` would move it to your home instead.',
      paths: ['~/projects/backup.txt', '~/projects/old.txt'],
      // result: backup.txt gone and old.txt holding what it held (the same file, or a copy of it)
      check: (s) => {
        const b0 = s.f0['~/projects/backup.txt'], o = s.files['~/projects/old.txt'];
        return !!b0 && !s.files['~/projects/backup.txt'] && o?.type === 'file' && (o.ino === b0.ino || o.text === b0.text);
      },
      nudge: (s) => !s.f0['~/projects/backup.txt'] ? 'There was no `backup.txt` when this quest began. Make one again, then rename it.' : '' },
    { id: 'rm', title: 'Clean up',
      goal: 'Delete `old.txt`.', try: 'rm old.txt', solve: () => ['rm old.txt\n', { wait: 600 }, 'y\n'],
      hints: ['The command is `rm`, for "remove". Tiny Core asks `remove \'old.txt\'?` first: type `y` and press Enter.'],
      learn: '`rm` deletes for good: there is no trash can. Tiny Core makes it ask first, but many Linux systems do not, so read the line before you press Enter.',
      paths: ['~/projects/old.txt'], check: (s) => !!s.f0['~/projects/old.txt'] && !s.files['~/projects/old.txt'],
      nudge: (s) => !s.f0['~/projects/old.txt'] ? 'There was no `old.txt` when this quest began. Make one again, then delete it.' : '' },
  ],
};
