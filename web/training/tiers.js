// The difficulty curve. A chapter's `tier` decides how much help its quests
// give and what that help costs; the engine and the UI read only this table.
//   showTry:   the command is on the card, with a "Type it" button
//   skippable: the whole chapter can be skipped
//   free:      how many of a quest's hints are free
//   hintCost:  points each further hint takes off the chapter's score
//   unlock:    seconds on a quest before paid hints can be opened
//   answer:    false (never shown) or the points showing it costs (0: free)
//   parTime:   default par seconds per quest
//   bench:     what the test bench says about a failed case: 'diff' (expected
//              and actual output), 'input' (what was wrong, and where the case
//              is) or 'count' (only that it failed)
export const TIERS = {
  1: { name: 'Basics', showTry: true, skippable: true, free: Infinity, hintCost: 0, unlock: 0, answer: 0, parTime: 30, bench: 'diff' },
  2: { name: 'Guided', free: Infinity, hintCost: 0, unlock: 0, answer: 0, parTime: 45, bench: 'diff' },
  3: { name: 'Standard', free: 1, hintCost: 10, unlock: 0, answer: 25, parTime: 90, bench: 'diff' },
  4: { name: 'Hard', free: 0, hintCost: 15, unlock: 120, answer: false, parTime: 150, bench: 'input' },
  5: { name: 'Expert', free: 0, hintCost: 20, unlock: 300, answer: false, parTime: 300, bench: 'count' },
};
export const tierOf = (ch) => TIERS[ch.tier] || TIERS[2];

// one line saying what help the tier gives
export function rules(ch) {
  const t = tierOf(ch);
  if (t.showTry) return 'The command is shown on every quest. You can skip this chapter.';
  const hints = t.free === Infinity ? 'Hints are free'
    : t.free > 0 ? `The first hint is free, each further one costs ${t.hintCost} points`
    : `Each hint costs ${t.hintCost} points` + (t.unlock ? ` and opens after ${Math.round(t.unlock / 60)} minutes on a quest` : '');
  const answer = t.answer === false ? 'no answer is shown' : t.answer ? `the answer costs ${t.answer} points` : 'the answer is a click away';
  return `${hints}; ${answer}.`;
}
