import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { altTextForPhoto, altTextFromCaption, GENERIC_ALT_TEXT, namesJerseyNumber } from '../alt-text.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const RE7KHO = JSON.parse(readFileSync(join(HERE, 'fixtures', 're7kho-photos.json'), 'utf8'))

// The phrasings that got through, or came out broken, on album vKoEKp (2026-12-15). Wording is
// from that album's live captions; the numbers are changed.
const VKOEKP_CAPTIONS = [
  'Players in black and yellow jerseys, including number 41 and number 8, huddle with their arms around each other beside a player in white.',
  'Players huddle together, with player 60 in black and yellow, player 41 in black and yellow, and player 8 in black and yellow visible.',
  'A player in black hits over the block of white number 53 as black numbers 8 and 44 and white and yellow number 88 watch.',
  'A player in a black jersey with yellow number 8 jumps to hit the ball, with players in black jerseys number 3 and 41 visible.',
  'Two players in black jerseys, one with number 44, shake hands on the court. A player in a black jersey with yellow trim and number 44 is visible.',
]

test('altTextForPhoto: uses the site\'s own alt_text as written', () => {
  const alt_text = 'Players in black and yellow uniforms huddle together with arms around each other.'
  assert.equal(altTextForPhoto({ alt_text, caption: VKOEKP_CAPTIONS[0] }), alt_text)
  // "yellow numbers" describes a uniform; it names no number.
  const uniform = 'A player in a black uniform with yellow numbers stands with open hands. Another player in a black uniform faces away.'
  assert.equal(altTextForPhoto({ alt_text: ` ${uniform} `, caption: 'x' }), uniform)
})

test('altTextForPhoto: an alt_text that names a number is refused, not trimmed', () => {
  for (const alt_text of ['Player 8 in black sets the ball.', 'A player wearing number eight sets the ball.', 'Evolution 17-1 players huddle.']) {
    assert.equal(altTextForPhoto({ alt_text, caption: 'A player in black sets the ball.' }), 'A player in black sets the ball.')
    assert.equal(altTextForPhoto({ alt_text, caption: null }), GENERIC_ALT_TEXT)
  }
})

test('altTextForPhoto: the vKoEKp captions without alt_text give the generic sentence, never a number or a fragment', () => {
  for (const caption of VKOEKP_CAPTIONS) assert.equal(altTextForPhoto({ alt_text: null, caption }), GENERIC_ALT_TEXT, caption)
})

test('altTextForPhoto: always a sentence, even with nothing to work from', () => {
  for (const photo of [{}, { alt_text: '', caption: '' }, { alt_text: '   ' }, { alt_text: 7, caption: 7 }, null, undefined]) {
    assert.equal(altTextForPhoto(photo), GENERIC_ALT_TEXT)
  }
  assert.ok(!namesJerseyNumber(GENERIC_ALT_TEXT))
})

test('altTextFromCaption: keeps the clean opening sentences and stops at the first that is not', () => {
  assert.equal(
    altTextFromCaption('Players in black and yellow uniforms celebrate on the court. Player 44 in black and player 8 in black are visible.'),
    'Players in black and yellow uniforms celebrate on the court.')
  assert.equal(altTextFromCaption('A player in blue digs the ball. Two teammates watch.'), 'A player in blue digs the ball. Two teammates watch.')
  assert.equal(altTextFromCaption('Player 8 digs the ball. Another player watches.'), null, '"Another player" means nothing once the sentence before it is gone')
})

test('altTextFromCaption: refuses every way a caption names a number', () => {
  for (const s of [
    'A player wearing #12 digs the ball.', 'A player wearing No. 7 sets the ball.', 'A player in jersey number 3 looks down.',
    'Players 3 and 12 block at the net.', 'A player wearing number twelve serves.', 'A coach talks to player twenty-two.', 'A player in jersey ７ serves.',
  ]) assert.equal(altTextFromCaption(s), null, s)
  assert.equal(altTextFromCaption('Two players in white block at the net.'), 'Two players in white block at the net.', 'a count of people is not a jersey number')
})

test('altTextFromCaption: refuses names and signage, wherever they sit', () => {
  for (const s of [
    'A player named Sikora spikes the ball.', 'Sikora spikes the ball.', 'A player, John Sikora, digs the ball.', 'A player in an ACC jersey serves.',
    'A player in a jersey that reads "LEWIS" digs the ball.', "A banner reads 'go tigers' above the net.", 'Players warm up vs. Lewis in the gym.', 'Players warm up vs. The Tigers.',
    'A player from St. Charles serves.',
  ]) assert.equal(altTextFromCaption(s), null, s)
  // Measured live on Re7kho: the banner text is dropped with its whole sentence.
  assert.equal(
    altTextFromCaption('Players in blue and yellow uniforms celebrate on the court, with one player jumping in the air. A banner reads "CENTRAL CATHOLIC TIGERS."'),
    'Players in blue and yellow uniforms celebrate on the court, with one player jumping in the air.')
  // A quote that runs across a sentence break never leaks its middle.
  assert.equal(altTextFromCaption('A banner reads "go tigers. A win is a win. The end" over the court.'), null)
})

test('altTextFromCaption: null for an empty, missing or cut-off caption', () => {
  for (const c of ['', '  ', null, undefined, 'A player in black and', 'a player serves.']) assert.equal(altTextFromCaption(c), null)
})

test('altTextFromCaption: stays under the 1000-character Instagram limit on a sentence end', () => {
  const out = altTextFromCaption('A player spikes the ball. '.repeat(60))
  assert.ok(out.length <= 1000 && out.length > 900)
  assert.match(out, /ball\.$/)
})

test('every real Re7kho caption gives either its own opening words or nothing, and never a digit', () => {
  let used = 0
  for (const { caption } of RE7KHO) {
    const out = altTextFromCaption(caption)
    if (out === null) continue
    used++
    assert.ok(caption.startsWith(out), `edited, so it can be a fragment: ${out}`)
    assert.match(out, /[.!?]$/)
    assert.doesNotMatch(out, /\d|["“”]/)
  }
  assert.ok(used > 5, `the fallback should still use a caption that needs no editing, used ${used}`)
})
