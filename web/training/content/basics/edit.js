const PAGERS = ['less', 'more', 'most'];
const EDITORS = ['vi', 'vim', 'nano', 'ed', 'emacs'];
const POEMS = ['~/poem.txt', '~/projects/poem.txt'];
// the skill is the program itself: one must have run, and be gone again
const ranAndLeft = (s, mem, names) => { const on = s.procs.some(p => names.includes(p)); if (on) mem.saw = true; return mem.saw && !on; };

export default {
  id: 'edit', title: 'Editing text', icon: 'pencil', tier: 2, requires: ['make'],
  blurb: 'Page through long output and survive the vi editor.',
  skills: ['page through long output', 'edit text in vi, and get out again'],
  quests: [
    { id: 'less', title: 'Long reads',
      intro: 'Some output is far longer than the screen, and scrolls straight past.',
      goal: 'Page through a long listing of `/bin` one screen at a time, then get back to the prompt.', try: 'ls -l /bin | less',
      solve: () => ['ls -l /bin | less\n', { wait: 1500 }, ' ', { wait: 500 }, 'q'],
      hints: ['Pipe the listing into `less`. Space goes down a page, `b` goes back, `/word` searches and `q` quits.'],
      learn: 'Pipe anything into `less` to read it at your own pace. Press `q` to get back to the prompt.',
      check: (s, mem) => ranAndLeft(s, mem, PAGERS) },
    // one vi session: save and stay, then change something and leave without saving it
    { id: 'vi-write', title: 'Write with vi',
      intro: 'One text editor is on nearly every Linux system: vi. It has modes: in normal mode keys are commands, in insert mode they type text.',
      goal: 'Open `poem.txt` in vi, write a line of text and save the file.', try: 'vi poem.txt',
      solve: () => ['vi poem.txt\n', { wait: 1500 }, 'iRoses are red\x1b', { wait: 300 }, ':w\n'],
      hints: ['Open the file with `vi` and its name. Press `i` to insert and type. Press Esc, then type `:w` and Enter to write the file. (`:wq` writes and quits in one go, which covers the next quest too.)'],
      learn: '`i` inserts, Esc returns to normal mode and `:w` writes the file. You are still in vi, with the poem saved.',
      paths: POEMS, par: 2, parTime: 120,
      // saved from inside an editor; staying in it (or not) is up to the learner
      check: (s, mem) => {
        if (s.procs.some(p => EDITORS.includes(p))) mem.saw = true;
        return !!mem.saw && POEMS.some(p => s.changed(p) && s.files[p].text?.trim());
      },
      // saved and already out of the editor (:wq): leaving vi is done as well
      chain: (s) => !s.procs.some(p => EDITORS.includes(p)),
      chainSolve: () => ['vi poem.txt\n', { wait: 1500 }, 'iRoses are red\x1b', { wait: 300 }, ':wq\n'],
      chainLearn: '`:wq` writes the file and quits in one go, so leaving vi is done too. `:w` alone saves and stays; `:q!` quits and throws unsaved changes away.' },
    { id: 'vi-escape', title: 'Escape from vi',
      intro: 'Sometimes you change a file and then want none of it.',
      goal: 'Change something else in the poem, then leave vi without saving that change.', try: ':q!',
      solve: () => ['x', { wait: 300 }, ':q!\n'],
      hints: ['Make any change (in normal mode `x` deletes a letter), press Esc, then type `:q!` and Enter. The `!` means "quit anyway, throw my changes away". Already left vi? Open the poem again.'],
      learn: '`:q!` quits without saving: the poem is as you last wrote it; check with `cat poem.txt`. `:wq` would have saved and quit in one go.',
      paths: POEMS, parTime: 90,
      // result: an editor ran and is gone, and the poem is as it was. A change
      // saved by mistake becomes the new starting point: try again from there.
      check: (s, mem) => {
        const poems = POEMS.filter(p => s.f0[p]);
        const text = () => poems.map(p => s.files[p]?.text ?? null).join('\0');
        mem.ref ??= poems.map(p => s.f0[p].text).join('\0');
        const on = s.procs.some(p => EDITORS.includes(p));
        if (!on && text() !== mem.ref) { mem.ref = text(); mem.saw = false; mem.saved = true; return false; }
        return poems.length > 0 && ranAndLeft(s, mem, EDITORS);
      },
      nudge: (s, mem) => mem.saved && !s.procs.some(p => EDITORS.includes(p))
        ? 'That change was saved. Open the poem again, change something, and leave without saving.' : '' },
  ],
};
