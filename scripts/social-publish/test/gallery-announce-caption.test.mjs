import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, mkdirSync, cpSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'
import { parseAlbumName, buildGalleryAnnounceCaption, selectionSentence } from '../gallery-announce-caption.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const SOCIAL = join(HERE, '..')
const REPO = join(SOCIAL, '..', '..')

const RE7KHO_ALBUM_NAME = 'HS Girls VB - JCA at ACC - 09-22-2026'

test('parseAlbumName: pulls the teams and a readable date out of the real Re7kho album name', () => {
  const { teams, eventDateLabel, title } = parseAlbumName(RE7KHO_ALBUM_NAME)
  assert.equal(teams, 'JCA at ACC')
  assert.equal(eventDateLabel, 'Sept. 22, 2026')
  assert.equal(title, 'HS Girls VB')
})

test('parseAlbumName: reads a college "A vs B, <title>" segment as the headline', () => {
  const r = parseAlbumName("College Men's VB - Lewis vs Loyola, Final Fall Preview - 11-14-2026")
  assert.equal(r.teams, 'Lewis vs Loyola, Final Fall Preview')
  assert.equal(r.eventDateLabel, 'Nov. 14, 2026')
})

test('selectionSentence: writes the count as a word, keeps the total, and falls back on an unreadable shape', () => {
  assert.equal(selectionSentence('10 of 89'), 'Ten frames here, out of 89 in the full gallery.')
  assert.equal(selectionSentence('1 of 5'), 'One frame here, out of 5 in the full gallery.')
  assert.equal(selectionSentence('6 of 6'), 'Six frames from the gallery.')
  assert.equal(selectionSentence('12 of 40'), '12 frames here, out of 40 in the full gallery.')
  assert.equal(selectionSentence('a few'), 'a few from the gallery.')
})

test('caption: invites a swipe and asks which FRAME, never who is in it', () => {
  const caption = buildGalleryAnnounceCaption({ albumName: RE7KHO_ALBUM_NAME, selectedOf: '10 of 89', series: 'other', galleryUrl: 'https://ninochavez.co/photography/albums/x' })
  assert.match(caption, /^JCA at ACC · Sept\. 22, 2026\n/)
  assert.match(caption, /Swipe through, and tell us which frame is your pick\./)
  assert.doesNotMatch(caption, /\bwho\b|tag (yourself|a friend)|tag your/i)
})

const RECKONING_ALBUM_NAME = 'Club Boys VB - JVA The Reckoning - 11-21-2026 to 11-23-2026'

test('parseAlbumName: a multi-day album reads as the whole date range, not its last day', () => {
  const r = parseAlbumName(RECKONING_ALBUM_NAME)
  assert.equal(r.eventDateLabel, 'Nov. 21–23, 2026')
  assert.equal(r.event, 'JVA The Reckoning')
  assert.equal(r.teams, null)
  assert.equal(parseAlbumName('Club VB - Turkey Smash - 11-30-2026 to 12-01-2026').eventDateLabel, 'Nov. 30–Dec. 1, 2026')
  assert.equal(parseAlbumName('Club VB - New Year Open - 12-30-2026 to 01-01-2027').eventDateLabel, 'Dec. 30, 2026–Jan. 1, 2027')
})

test('caption: an album with no matchup leads with its event name and sends followers to the name the links page shows', () => {
  const caption = buildGalleryAnnounceCaption({ albumName: RECKONING_ALBUM_NAME, selectedOf: '10 of 631', series: 'other', galleryUrl: 'https://ninochavez.co/photography/albums/x' })
  assert.match(caption, /^JVA The Reckoning · Nov\. 21–23, 2026\n/)
  assert.match(caption, /Full gallery: tap the profile link and open JVA The Reckoning\.\n/)
  assert.doesNotMatch(caption, /Club Boys VB|11-21-2026/)
})

test('parseAlbumName: never throws on an unfamiliar shape, returns nulls instead', () => {
  const r = parseAlbumName('Some Random Album Title')
  assert.equal(r.teams, null)
  assert.equal(r.eventDateLabel, null)
  assert.equal(r.title, 'Some Random Album Title')
})

test('caption: never claims the selection is Nino\'s "favorites" — it is an unattended heuristic pick, not his judgment', () => {
  const caption = buildGalleryAnnounceCaption({
    albumName: RE7KHO_ALBUM_NAME, galleryUrl: 'https://ninochavez.co/photography/albums/x', selectedOf: '8 of 120', series: 'other',
  })
  assert.doesNotMatch(caption, /favorites/i)
  assert.match(caption, /Eight frames here, out of 120 in the full gallery\./)
})

test('caption: "#grassvolleyball" only appears for the letspepper (grass triples) series — Re7kho is an indoor match', () => {
  const other = buildGalleryAnnounceCaption({ albumName: RE7KHO_ALBUM_NAME, selectedOf: '8 of 120', series: 'other' })
  assert.doesNotMatch(other, /#grassvolleyball/)
  const lpo = buildGalleryAnnounceCaption({ albumName: 'Bell Pepper Open - A at B - 09-22-2026', selectedOf: '8 of 40', series: 'lpo' })
  assert.match(lpo, /#grassvolleyball/)
})

test('caption: a high-school album never contains a player name, a score, or "tag yourselves"', () => {
  const caption = buildGalleryAnnounceCaption({
    albumName: RE7KHO_ALBUM_NAME, galleryUrl: 'https://ninochavez.co/photography/albums/hs-girls-vb-jca-at-acc-09-22-2026-Re7kho',
    selectedOf: '8 of 120', series: 'other',
  })
  assert.doesNotMatch(caption, /tag yourselves/i)
  assert.doesNotMatch(caption, /\bwon\b|\bwins\b|\bdefeat|\bscore\b|\bfinal\b/i)
  assert.match(caption, /JCA at ACC/)
  assert.match(caption, /Sept\. 22, 2026/)
  assert.match(caption, /out of 120/)
})

test('caption: points to the profile link, not letspepper.com/gallery or the direct album URL, when the album is not in the letspepper series', () => {
  const caption = buildGalleryAnnounceCaption({
    albumName: RE7KHO_ALBUM_NAME, galleryUrl: 'https://ninochavez.co/photography/albums/hs-girls-vb-jca-at-acc-09-22-2026-Re7kho',
    selectedOf: '8 of 120', series: 'other',
  })
  assert.doesNotMatch(caption, /letspepper\.com\/gallery/)
  assert.doesNotMatch(caption, /ninochavez\.co\/photography\/albums/)
  assert.match(caption, /Full gallery: tap the profile link and open JCA at ACC/, 'names the album so the links page leads to THIS gallery after newer ones publish')
})

test('caption: the Facebook copy keeps the direct album link, since Facebook makes caption URLs clickable', () => {
  const galleryUrl = 'https://ninochavez.co/photography/albums/hs-girls-vb-jca-at-acc-09-22-2026-Re7kho'
  const facebook = buildGalleryAnnounceCaption({
    albumName: RE7KHO_ALBUM_NAME, galleryUrl, selectedOf: '8 of 120', series: 'other', channel: 'facebook',
  })
  assert.match(facebook, new RegExp(`Full gallery: ${galleryUrl.replace(/[.]/g, '\\.')}`))
  assert.doesNotMatch(facebook, /profile link/)
})

test('caption: links letspepper.com/gallery when the album IS in the letspepper series', () => {
  const caption = buildGalleryAnnounceCaption({
    albumName: 'Bell Pepper Open - Teams A at B - 09-22-2026', galleryUrl: 'https://ninochavez.co/photography/albums/whatever-abc123',
    selectedOf: '8 of 40', series: 'lpo',
  })
  assert.match(caption, /letspepper\.com\/gallery/)
  assert.doesNotMatch(caption, /ninochavez\.co\/photography\/albums/, 'no direct album link when routed to letspepper.com/gallery')
})

test('caption: --venue and --teams override the parsed album name', () => {
  const caption = buildGalleryAnnounceCaption({
    albumName: RE7KHO_ALBUM_NAME, venue: 'Angels Christian Academy', teams: 'Jesuit Catholic vs. Angels Christian',
    selectedOf: '8 of 120', series: 'other',
  })
  assert.match(caption, /Jesuit Catholic vs\. Angels Christian/)
  assert.match(caption, /Angels Christian Academy/)
})

// --- the real reader-contract gate ------------------------------------------

function sandbox() {
  const root = mkdtempSync(join(tmpdir(), 'gallery-caption-audit-'))
  mkdirSync(join(root, 'tools', 'lib'), { recursive: true })
  mkdirSync(join(root, 'scripts', 'social-publish', 'queue'), { recursive: true })
  cpSync(join(REPO, 'tools', 'lib', 'encounter-audit.mjs'), join(root, 'tools', 'lib', 'encounter-audit.mjs'))
  cpSync(join(REPO, 'tools', 'lib', 'invoked-directly.mjs'), join(root, 'tools', 'lib', 'invoked-directly.mjs'))
  cpSync(join(REPO, 'tools', 'lib', 'copy-segments.mjs'), join(root, 'tools', 'lib', 'copy-segments.mjs'))
  cpSync(join(REPO, 'scripts', 'social-publish', 'vary-captions.mjs'), join(root, 'scripts', 'social-publish', 'vary-captions.mjs'))
  cpSync(join(REPO, 'reader-contract.json'), join(root, 'reader-contract.json'))
  return { root, cleanup: () => rmSync(root, { recursive: true, force: true }) }
}

test('the generated Re7kho caption passes pnpm reader:check:social (--strict) unmodified', () => {
  const caption = buildGalleryAnnounceCaption({
    albumName: RE7KHO_ALBUM_NAME, galleryUrl: 'https://ninochavez.co/photography/albums/hs-girls-vb-jca-at-acc-09-22-2026-Re7kho',
    selectedOf: '8 of 120', series: 'other',
  })
  const sb = sandbox()
  try {
    writeFileSync(join(sb.root, 'scripts', 'social-publish', 'queue', 'gallery-announce.json'),
      JSON.stringify({ event: 'gallery-announce', items: [{ id: 'Re7kho-gallery-announce', caption }] }, null, 2))
    // Throws (non-zero exit) on any BLOCK, or on any WARN under --strict — exactly
    // what post-reels.mjs's inline encounter-audit call, and `pnpm reader:check:social`,
    // both enforce before a real publish.
    execFileSync('node', [join(sb.root, 'tools', 'lib', 'encounter-audit.mjs'),
      `--root=${sb.root}`, '--surface=social publishing queue', '--strict'], { stdio: 'pipe' })
  } finally { sb.cleanup() }
})

test('a college caption carrying the school @-mention line also passes the reader-contract gate', () => {
  const DWDCET = "College Women's VB - Millikin at North Central - 09-23-2026"
  const caption = buildGalleryAnnounceCaption({
    albumName: DWDCET, venue: 'Gregory Arena, Naperville', selectedOf: '10 of 43', series: 'other',
    result: { line: 'North Central won 3-0.' }, schoolTags: [{ handle: 'nccwomensvb' }, { handle: 'mubigblue' }],
  })
  assert.match(caption, /@nccwomensvb.*@mubigblue/)
  const sb = sandbox()
  try {
    writeFileSync(join(sb.root, 'scripts', 'social-publish', 'queue', 'gallery-announce.json'),
      JSON.stringify({ event: 'gallery-announce', items: [{ id: 'DWdCET-gallery-announce', caption }] }, null, 2))
    execFileSync('node', [join(sb.root, 'tools', 'lib', 'encounter-audit.mjs'),
      `--root=${sb.root}`, '--surface=social publishing queue', '--strict'], { stdio: 'pipe' })
  } finally { sb.cleanup() }
})
