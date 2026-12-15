import assert from 'node:assert/strict'
import test, { beforeEach, afterEach } from 'node:test'
import { readFileSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createAlbumSlug, slugify, accountForSeries, appendGalleryAnnounceItem, nextStepMessage, main } from '../build-gallery-announce.mjs'
import { GENERIC_ALT_TEXT } from '../alt-text.mjs'
import { chicagoLabel } from '../notify.mjs'
import { galleryPhotoSource, r2PutPhoto } from '../gallery-photo-source.mjs'
import { verifyPng } from '../../story-assets/preflight.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const RE7KHO = JSON.parse(readFileSync(join(HERE, 'fixtures', 're7kho-photos.json'), 'utf8'))
const RE7KHO_ALBUM_NAME = 'HS Girls VB - JCA at ACC - 09-22-2026'
const SITE = 'https://ninochavez.co/photography'

/** Stubs the exact two endpoints build-gallery-announce.mjs reads — the public
 * /api/album-photos page-mode payload and the album page's og:title — with the
 * real Re7kho fixture (pulled live 2026-09-25, same file select-gallery-photos
 * and alt-text tests use). No live network in this test file. */
function stubFetch({ albumKey = 'Re7kho', albumName = RE7KHO_ALBUM_NAME, photos = RE7KHO } = {}) {
  return async (url) => {
    const u = String(url)
    if (u.includes('/api/album-photos')) {
      if (!u.includes(`albumKey=${albumKey}`)) return Response.json({ photos: [] }) // a different key: no photos
      const page = Number(new URL(u).searchParams.get('page') || '1')
      return Response.json({ photos: page === 1 ? photos : [], totalCount: photos.length })
    }
    if (u.endsWith(`/albums/${albumKey}`)) {
      return new Response(`<meta property="og:title" content="${albumName} | Nino Chavez Photography">`, { status: 200 })
    }
    if (u.includes('/albums/')) return new Response('not found', { status: 404 }) // any other album key: unlisted/nonexistent
    throw new Error(`stubFetch: unexpected URL ${u}`)
  }
}

let originalFetch
beforeEach(() => { originalFetch = globalThis.fetch })
afterEach(() => { globalThis.fetch = originalFetch })

test('slugify/createAlbumSlug replicate the photography site\'s own src/lib/utils.ts exactly', () => {
  // Verified live 2026-09-25: this exact slug 200s at
  // https://ninochavez.co/photography/albums/hs-girls-vb-jca-at-acc-09-22-2026-Re7kho
  assert.equal(slugify('HS Girls VB - JCA at ACC - 09-22-2026'), 'hs-girls-vb-jca-at-acc-09-22-2026')
  assert.equal(createAlbumSlug('HS Girls VB - JCA at ACC - 09-22-2026', 'Re7kho'), 'hs-girls-vb-jca-at-acc-09-22-2026-Re7kho')
  assert.equal(createAlbumSlug("Lewis vs Pepperdine - Winter 2026", 'pHqw25'), 'lewis-vs-pepperdine-winter-2026-pHqw25')
})

test('accountForSeries: Flickday publishes every gallery announcement, regardless of series', () => {
  assert.equal(accountForSeries('lpo'), 'flickday')
  assert.equal(accountForSeries('other'), 'flickday')
  assert.equal(accountForSeries(undefined), 'flickday')
})

test('appendGalleryAnnounceItem: adds a new item, keeps every existing one exactly as it was', () => {
  const queue = { event: 'gallery-announce', items: [{ id: 'album-1-gallery-announce', status: 'posted', ig_media_id: 'x' }] }
  const { queue: next } = appendGalleryAnnounceItem(queue, { id: 'album-2-gallery-announce', status: 'held' })
  assert.equal(next.items.length, 2)
  assert.deepEqual(next.items[0], queue.items[0])
  assert.equal(next.items[1].id, 'album-2-gallery-announce')
})

test('appendGalleryAnnounceItem: refuses a duplicate id rather than double-adding the album', () => {
  const queue = { items: [{ id: 'album-1-gallery-announce' }] }
  const r = appendGalleryAnnounceItem(queue, { id: 'album-1-gallery-announce' })
  assert.match(r.refused, /already in queue\/gallery-announce\.json/)
})

test('appendGalleryAnnounceItem: an empty/missing queue just gets the one item', () => {
  const { queue } = appendGalleryAnnounceItem(undefined, { id: 'album-1-gallery-announce' })
  assert.equal(queue.items.length, 1)
  assert.equal(queue.event, 'gallery-announce')
})

test('HDR rows source the photography HDR route, copy its JPEG bytes unchanged to R2, and keep a stable R2 URL', async () => {
  const bytes = Buffer.from([0xff, 0xd8, 0xff, 0xe1, 0x47, 0x4d, 0x41, 0x50, 0x01, 0x02]) // representative JPEG/gain-map payload
  const photo = { photo_id: 'Re7kho-acc-v-jca-01', image_key: 'acc-v-jca-01', cf_image_id: 'replacement-sdr-id', hdr_web_available: true, aspect_ratio: 0.8 }
  assert.deepEqual(galleryPhotoSource(photo, SITE), {
    kind: 'hdr', url: `${SITE}/api/hdr/Re7kho-acc-v-jca-01`,
  })
  let fetchedUrl
  let written
  let command
  const result = await r2PutPhoto({
    photo, site: SITE, bucket: 'flickday-social', publicBase: 'https://pub.example.test', event: 'gallery-announce-Re7kho', key: 'slide-01', tmp: '/tmp/hdr-slide.jpg',
    fetchImpl: async (url) => { fetchedUrl = url; return new Response(bytes, { status: 200, headers: { 'content-type': 'image/jpeg' } }) },
    writeFileSyncImpl: (_path, value) => { written = Buffer.from(value) },
    execFileSyncImpl: (...args) => { command = args },
  })
  assert.equal(fetchedUrl, `${SITE}/api/hdr/Re7kho-acc-v-jca-01`)
  assert.deepEqual(written, bytes, 'the upload staging bytes must exactly equal the HDR response')
  assert.equal(result.url, 'https://pub.example.test/gallery-announce-Re7kho/slide-01.jpg')
  assert.equal(result.source.kind, 'hdr')
  assert.ok(result.tmp, 'callers build the contact sheet from the staged file, so it must be returned')
  assert.equal(command[0], 'npx')
  assert.ok(command[1].includes('--file=/tmp/hdr-slide.jpg'))
})

test('non-HDR rows keep the existing Cloudflare large fallback', () => {
  const photo = { photo_id: 'Re7kho-acc-v-jca-02', image_key: 'acc-v-jca-02', cf_image_id: 'Re7kho-acc-v-jca-02', hdr_web_available: false, aspect_ratio: 1.5 }
  assert.deepEqual(galleryPhotoSource(photo, SITE), {
    kind: 'cf-large', url: 'https://imagedelivery.net/wg34HB28-JkySWVm5fW4kA/Re7kho-acc-v-jca-02/large',
  })
})


// --- main(), against a stubbed fetch (the real Re7kho fixture, no live network) ---
// build-gallery-announce.mjs itself has been run live against the real album
// separately (see the report) to prove the endpoints and the slug/URL it
// derives are real; these tests exercise its LOGIC deterministically, offline,
// and — critically — write their manifest to a throwaway tmp path via --out,
// never to the repo's real .temp/gallery-announce-Re7kho.dry-run.json (a run of
// this test file must never silently overwrite that deliverable with a
// --count 3 test manifest).

test('main(): refuses without --series, before any network call', async () => {
  await assert.rejects(() => main(['--album-key', 'Re7kho']), /Required: --series/)
})

test('main(): refuses without --album-key', async () => {
  await assert.rejects(() => main(['--series', 'other']), /Required: --album-key/)
})

test('main(): in winter the post is scheduled for noon Central, not 11am', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-15T13:00:00Z') }) // 7am Central
  globalThis.fetch = stubFetch()
  const dir = mkdtempSync(join(tmpdir(), 'gallery-announce-winter-test-'))
  try {
    const { item } = await main(['--album-key', 'Re7kho', '--series', 'other', '--dry-run', '--count', '2', '--out', join(dir, 'm.json'), '--strategy', 'caption'])
    assert.equal(item.holdUntil, '2026-12-15T15:00:00.000Z')
    assert.equal(item.scheduledAt, '2026-12-15T18:00:00.000Z')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('main(): every slide carries the site\'s alt_text, and a row without one gets no number from its caption', async () => {
  const written = 'A player in a light uniform reaches for the ball.'
  const photos = RE7KHO.map((p, i) => ({ ...p, caption: `${p.caption} Player 30 and numbers 2 and 18 watch.`, alt_text: i % 2 ? written : null }))
  globalThis.fetch = stubFetch({ photos })
  const dir = mkdtempSync(join(tmpdir(), 'gallery-announce-alt-test-'))
  try {
    const { item, manifest } = await main(['--album-key', 'Re7kho', '--series', 'other', '--dry-run', '--count', '10', '--out', join(dir, 'm.json'), '--strategy', 'caption'])
    const byKey = new Map(photos.map((p) => [p.image_key, p]))
    const sources = new Set()
    for (const slide of manifest.selected) {
      const photo = byKey.get(slide.image_key)
      sources.add(photo.alt_text ? 'written' : 'fallback')
      if (photo.alt_text) assert.equal(slide.alt_text, written)
      else assert.ok(slide.alt_text === GENERIC_ALT_TEXT || photo.caption.startsWith(slide.alt_text), slide.alt_text)
      assert.doesNotMatch(slide.alt_text, /\d/)
    }
    assert.deepEqual(item.children.map((c) => c.alt_text), manifest.selected.map((s) => s.alt_text))
    assert.equal(sources.size, 2, 'the pick must cover both kinds of row for this test to mean anything')
    assert.equal(item.facebook_alt_text, item.children[0].alt_text)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('main(): --dry-run produces a manifest at --out and touches nothing else', async () => {
  globalThis.fetch = stubFetch()
  const dir = mkdtempSync(join(tmpdir(), 'gallery-announce-build-test-'))
  const out = join(dir, 'manifest.json')
  try {
    const result = await main(['--album-key', 'Re7kho', '--series', 'other', '--dry-run', '--count', '3', '--out', out, '--strategy', 'caption'])
    assert.equal(result.outPath, out)
    assert.equal(JSON.parse(readFileSync(out, 'utf8')).account, 'flickday')
    assert.equal(result.manifest.account, 'flickday')
    assert.deepEqual(result.item.collab, { status: 'ask' })
    assert.deepEqual(result.item.collaborators, [])
    assert.equal(result.item.series, 'other', 'the item records its series so a later --refresh-caption survives --reassign')
    assert.equal(result.manifest.selected.length, 3)
    assert.match(result.manifest.assets, /^3 of \d+$/)
    assert.ok(result.manifest.selected.every((s) => /imagedelivery\.net/.test(s.url)), 'dry-run must use the unhosted imagedelivery.net URL, never R2')
    assert.ok(result.manifest.selected.every((s) => /NOT yet re-hosted/.test(s.source)))
    assert.doesNotMatch(result.manifest.caption, /tag yourselves/i)
    assert.equal(result.manifest.gallery_url, 'https://ninochavez.co/photography/albums/hs-girls-vb-jca-at-acc-09-22-2026-Re7kho')
    // scheduledAt must NOT equal holdUntil (fixed 2026-09-26 — see nextAllowedSlot in
    // notify.mjs): it's the first ALLOWED_HOURS_CENTRAL slot at/after holdUntil, since that's
    // the field the Worker's eligibleNow() actually gates a scheduled item's publish on.
    assert.notEqual(result.item.scheduledAt, result.item.holdUntil)
    assert.ok(new Date(result.item.scheduledAt).getTime() >= new Date(result.item.holdUntil).getTime())
    assert.match(chicagoLabel(result.item.scheduledAt), /^\w+ (12|5):00 PM Central$/, 'scheduledAt must land on noon or 5pm Central, whatever the season')

    // Companion Story: rendered next to the manifest, linked to the carousel, exact dimensions.
    assert.equal(result.story.item.linked_item_id, result.item.id)
    assert.equal(result.story.item.media_type, 'STORIES')
    assert.equal(result.story.item.account, result.item.account)
    verifyPng(result.story.imagePath, { width: 1080, height: 1920 })
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

// --- nextStepMessage(): pure, so testable without exercising a real (non-dry-run) build ---

test('nextStepMessage: a neutral next-step line when the standing route already exists', () => {
  assert.equal(
    nextStepMessage(true),
    'Next: seed-kv.mjs --event gallery-announce --append --put (publish-album.ts runs this automatically).',
  )
  assert.doesNotMatch(nextStepMessage(true), /graph-routes\.json/, 'must not mention the route file when it is not the problem')
})

test('nextStepMessage: mentions graph-routes.json only when the route is actually absent', () => {
  assert.match(nextStepMessage(false), /graph-routes\.json/)
  assert.match(nextStepMessage(false), /does not yet/)
})

test('main(): refuses an unlisted/private album (album page 404) rather than announcing it', async () => {
  globalThis.fetch = stubFetch() // only Re7kho's album page resolves; anything else 404s
  await assert.rejects(
    () => main(['--album-key', 'thisAlbumKeyShouldNotExist999', '--series', 'other', '--dry-run']),
    /is not public|could not confirm/,
  )
})

// One live check, against the real site, that the endpoints and the derived
// slug/URL are real — not a mock's opinion of them. Gated behind an env var so
// `pnpm test:social` stays fully offline by default (that's the point of the
// stub above); set LIVE_NETWORK=1 to actually hit the real site.
test('live: the real album page for the derived Re7kho slug actually resolves (200, not 404)',
  { timeout: 15_000, skip: !process.env.LIVE_NETWORK && 'set LIVE_NETWORK=1 to run this against the real site' },
  async () => {
    const res = await fetch(`${SITE}/albums/${createAlbumSlug(RE7KHO_ALBUM_NAME, 'Re7kho')}`)
    assert.equal(res.status, 200)
  })
