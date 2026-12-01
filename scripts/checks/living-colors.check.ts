/**
 * "Living Inside It" colours: the small top line (lead-in) must take the
 * colour the user picks, and a word's own colour (word dock → Color) must
 * paint that word, on every row — lead-in included.
 *
 *   npx tsx scripts/checks/living-colors.check.ts
 */
import assert from 'node:assert/strict';
import { buildKineticComposition, type Metrics } from '../../src/lib/kinetic/engine';

let n = 0;
const check = (name: string, fn: () => void) => {
  fn();
  n++;
  console.log(`  PASS  ${name}`);
};

// Fixed-width stand-in metrics: layout geometry is irrelevant to colours.
const metrics: Metrics = {
  fontFamily: 'Test',
  fontWeight: 400,
  advance: (s: string) => 0.6 * [...s].length,
  vertical: () => ({ ascent: 0.8, descent: 0.2 }),
  runWidth: (t: string) => 0.6 * [...t].length,
  fingerprint: () => 1,
};

const TEXT = 'Paradox was never just a clothing brand.';
const lettersOf = (args: { accent: string; base: string; wordColors?: Array<string | null | undefined> }) => {
  const comp = buildKineticComposition({
    template: 'livingTeal',
    captions: [{ sequence: 1, start: 0, end: 3, text: TEXT, wordColors: args.wordColors }],
    accentColor: args.accent,
    baseColor: args.base,
    frame: { W: 1080, H: 1920 },
    metricsFor: () => metrics,
    fontFor: () => ({ family: 'Test', weight: 400 }),
  });
  return comp.scenes[0].letters;
};
const LEAD = 0;
const rgb = (c: string) => c.replace(/\s+/g, '').toLowerCase();

check('preset colours keep the design tint on the lead-in', () => {
  const lead = lettersOf({ accent: '#2DD4BF', base: '#FFFFFF' }).filter((L) => L.slot === LEAD);
  assert.ok(lead.length > 0, 'caption has a lead-in row');
  for (const L of lead) assert.equal(rgb(L.color), 'rgba(167,243,208,0.55)');
});

check('a picked colour paints the lead-in in that exact colour', () => {
  const lead = lettersOf({ accent: '#1E2A5A', base: '#1E2A5A' }).filter((L) => L.slot === LEAD);
  for (const L of lead) assert.equal(rgb(L.color), 'rgb(30,42,90)', `lead-in letter ${L.ch}`);
});

check("a word's own colour paints that word, lead-in included", () => {
  // Word 0 "Paradox" (lead-in) pink, word 4 "a" (a big line) red.
  const colors = ['#FF2D87', null, null, null, '#FF0000'];
  const letters = lettersOf({ accent: '#2DD4BF', base: '#FFFFFF', wordColors: colors });
  const paradox = letters.filter((L) => L.slot === LEAD && L.wordIndex === 0);
  assert.ok(paradox.length === 7, `PARADOX has 7 letters, got ${paradox.length}`);
  for (const L of paradox) assert.equal(rgb(L.color), 'rgb(255,45,135)');
  // the other lead-in word keeps the row colour
  const was = letters.filter((L) => L.slot === LEAD && L.wordIndex === 1);
  for (const L of was) assert.equal(rgb(L.color), 'rgba(167,243,208,0.55)');
});

check('a coloured word on a big line takes its colour; its neighbours do not', () => {
  const plain = lettersOf({ accent: '#2DD4BF', base: '#FFFFFF' });
  const colored = lettersOf({ accent: '#2DD4BF', base: '#FFFFFF', wordColors: [null, null, null, null, '#FF0000'] });
  assert.equal(plain.length, colored.length);
  let changed = 0;
  colored.forEach((L, i) => {
    if (L.ch === 'A' && rgb(L.color) === 'rgb(255,0,0)') changed++;
    else assert.equal(L.color, plain[i].color, `letter ${i} (${L.ch}) unchanged`);
  });
  assert.equal(changed, 1, 'exactly the one-letter word "A" is red');
});

console.log(`\n${n} checks passed`);
