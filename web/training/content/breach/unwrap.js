import { word } from '../../lib.js';
import { breachCase, backupHome, exfil, notes, DB } from './case.js';

const OUT = '~/recovered.txt';

export default {
  id: 'unwrap', title: 'Layers', icon: 'layers', tier: 4, requires: ['trail'],
  blurb: 'The archive the intruder packed is wrapped several times over, and has no name to say how. Get the text back.',
  skills: ['identify files by their magic bytes', 'unpack gzip and tar by hand', 'undo reversed and ROT13 text'],
  setup: async (code, now) => ({ files: [await exfil(breachCase(code, now)), ...backupHome()] }),
  quests: [
    { id: 'what', title: 'What is it?',
      intro: `\`${DB}\` has no extension, and this system has no \`file\` command to guess what it is.`,
      goal: 'Find out what kind of file it is, and list what is inside it.',
      try: `hexdump -C ${DB} | head -2; tar tzf ${DB}`,
      hints: ['The first bytes of a file usually say what it is. `hexdump -C FILE | head` shows them. Look up the first two bytes.',
        '`1f 8b` starts every gzip file. Unzip a copy, or read it with `gunzip -c < FILE`, and look at the bytes of what comes out: `ustar` near the start means a tar archive.'],
      learn: 'Magic bytes: gzip starts `1f 8b`, tar has `ustar` at byte 257, ELF programs start `7f 45 4c 46`. Names lie; bytes do not.',
      par: 3,
      check: (s) => s.saw(word('notes.dat')) },
    { id: 'plain', title: 'Plain text',
      goal: `Get the text inside back into plain, readable form, and save it as \`${OUT}\`.`,
      try: "cd /tmp && tar xzf " + DB + " && gunzip -c < notes.dat | rev | tr 'A-Za-z' 'N-ZA-Mn-za-m' > ~/recovered.txt",
      hints: ['Every layer has its own tell. Check the bytes again after each step.',
        'When the text reads backwards, `rev` turns each line around. When the words are still nonsense, you met that scramble in the finale.'],
      learn: 'Four layers: gzip, tar, gzip again, and lines that were scrambled and reversed. Each one was easy once you knew what it was. The notes name a vault passphrase.',
      paths: [OUT], par: 4, parTime: 300,
      check: (s, mem, run) => {
        const want = notes(breachCase(run.code, run.now)).find(l => l.startsWith('vault passphrase'));
        return s.changed(OUT) && (s.files[OUT]?.text || '').toLowerCase().includes(want);
      },
      nudge: (s) => s.files[OUT]?.text?.trim() ? '`recovered.txt` is not plain text yet. Look at it: does it read backwards, or are the words scrambled?' : '' },
  ],
};
