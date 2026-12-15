/**
 * Alt text for one gallery-announce photo. It never carries a jersey number, and never a
 * player or school name lifted from a caption, because many subjects here are minors.
 *
 * Three sources, in order:
 *   1. `alt_text` — the photography site's own screen-reader sentence, written for this job
 *      with no numbers or names (contract: that repo's src/lib/ai/alt-text-contract.ts).
 *      /api/album-photos returns it on every photo row in page mode, which is the mode
 *      build-gallery-announce.mjs reads. Checked live 2026-12-15: present on all 393 photos of
 *      the 6 most recent albums, no digit in any of them.
 *   2. `caption` — for a row without a usable `alt_text`. The caption is search metadata and
 *      names every legible jersey number on purpose, so only its opening sentences that need
 *      no editing are used.
 *   3. GENERIC_ALT_TEXT — when the caption's first sentence is not usable either. Sending no
 *      alt text instead would leave Instagram to generate its own, which nobody here reviews.
 *
 * Nothing here deletes words from a sentence. Until 2026-12-15 this module cut the numbers and
 * names out of the caption with patterns. Album vKoEKp queued "including and, huddle" and left
 * "player 30" and "numbers 2 and 18" in, because no list of patterns covers how a caption can
 * phrase a number. A sentence is now used whole or not at all.
 */

const IG_ALT_TEXT_MAX = 1000

export const GENERIC_ALT_TEXT = 'A photo from this gallery.'

const NUMBER_WORDS = 'zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety'
const SPELLED_JERSEY_NUMBER = new RegExp(`\\b(?:numbers?|numbered|players?|jerseys?)\\s+(?:${NUMBER_WORDS})\\b`, 'i')

/** Any digit counts as a jersey number, the same rule as the photography repo's contract. */
export function namesJerseyNumber(text) {
  return /\p{N}/u.test(text) || SPELLED_JERSEY_NUMBER.test(text)
}

// The words this site's captions open a sentence with (measured over 313 captions, 2026-12-15).
// A closed list, because a capital on the first word cannot tell "Spectators" from a surname.
const OPENERS = 'A|An|The|One|Two|Three|Four|Five|Six|Several|Player|Players|Teammates|Coaches|Spectators|Another|Other'
const OPENS_PLAINLY = new RegExp(`^(?:${OPENERS})\\s`)
const SENTENCE_BREAK = new RegExp(`(?<=[.!?])\\s+(?=(?:${OPENERS})\\s)`)

function usableSentence(sentence) {
  return OPENS_PLAINLY.test(sentence) &&
    /[.!?]$/.test(sentence) && // no end mark means the caption was cut off
    !/\b(?:vs|no)\.$/i.test(sentence) && // "... vs." is an abbreviation, not a sentence end
    !/\s\S*\p{Lu}/u.test(sentence) && // a capital past the first word: a name, a school, signage
    !/["“”]|(?:^|\s)['‘]/.test(sentence) && // quoted text is signage read off the photo
    !namesJerseyNumber(sentence)
}

/**
 * The caption's opening sentences, up to the first one that cannot be used as written, or null
 * when that is the first. It stops there rather than skipping ahead: a later sentence leans on
 * the one before it ("Another player ..."), and a quote can run across a sentence break.
 */
export function altTextFromCaption(caption) {
  if (typeof caption !== 'string') return null
  let out = ''
  for (const sentence of caption.replace(/\s+/g, ' ').trim().split(SENTENCE_BREAK)) {
    const next = out ? `${out} ${sentence}` : sentence
    if (!usableSentence(sentence) || next.length > IG_ALT_TEXT_MAX) break
    out = next
  }
  return out || null
}

/** Alt text for one /api/album-photos row. Always a non-empty string with no jersey number. */
export function altTextForPhoto(photo) {
  const written = typeof photo?.alt_text === 'string' ? photo.alt_text.trim() : ''
  if (written && written.length <= IG_ALT_TEXT_MAX && !namesJerseyNumber(written)) return written
  return altTextFromCaption(photo?.caption) ?? GENERIC_ALT_TEXT
}
