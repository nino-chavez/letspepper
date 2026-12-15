/**
 * Worker tests specific to the gallery-announce campaign: the Facebook
 * carousel crosspost (unpublished photos + attached_media feed post, alt
 * text, and the explicit refusal when only a System User token is
 * available) and the hold/veto gate applied to both destinations.
 *
 * Mirrors worker/test/index.test.mjs's fixtures and fakeKv/runQueue helpers
 * rather than importing them (that file has no exports for them).
 */
import assert from 'node:assert/strict'
import test, { beforeEach } from 'node:test'
import worker, { _resetPageTokenCacheForTests } from '../src/index.js'
import { appendPayload, veto, lostState } from '../../seed-kv.mjs'

// A resolved Page token is cached module-wide (a real Worker instance reuses it
// across requests); reset it before each test so tests targeting the SAME
// flickday page_id don't see a token resolved by an earlier test in this file.
beforeEach(() => _resetPageTokenCacheForTests())

const EVENT = 'gallery-announce-worker-test'
const ROUTE = {
  reason: 'test fixture: gallery-announce carousel standing route',
  approved: '2026-09-25',
  accounts: ['flickday'],
}

function carouselQueue(overrides = {}) {
  return {
    event: EVENT,
    meta: { route: { ...ROUTE } },
    items: [
      {
        id: 'gallery-announce-re7kho',
        account: 'flickday',
        channels: ['instagram', 'facebook'],
        media_type: 'CAROUSEL',
        children: [
          { media_type: 'IMAGE', image_url: 'https://cdn.example.test/re7kho/01.jpg', alt_text: 'A player in a blue jersey sets the ball near the net.' },
          { media_type: 'IMAGE', image_url: 'https://cdn.example.test/re7kho/02.jpg', alt_text: 'A player in a black jersey digs a low ball on the court.' },
        ],
        caption: 'HS Girls VB — JCA at ACC, Sept. 22. 120 photos in the gallery.',
        facebook_caption: 'HS Girls VB — JCA at ACC, Sept. 22. 120 photos in the gallery.',
        collaborators: ['nino.chavez.photo'],
        scheduledAt: '2026-09-25T00:00:00.000Z',
        status: 'pending',
        facebook_status: 'pending',
      },
      ...(overrides.items || []),
    ],
  }
}

function fakeKv(queue) {
  const values = new Map([[EVENT, JSON.stringify(queue)]])
  return {
    async get(key) { return values.get(key) ?? null },
    async put(key, value) { values.set(key, value) },
  }
}

async function runQueue(queue, fetchImpl, envOverrides = {}) {
  const originalFetch = globalThis.fetch
  const kv = fakeKv(queue)
  globalThis.fetch = fetchImpl
  try {
    const response = await worker.fetch(
      new Request('https://worker.example.test/run?key=trigger&force=1'),
      { QUEUE: kv, IG_ACCESS_TOKEN: 'system-token', TRIGGER_KEY: 'trigger',
        ACTIVE_EVENTS: EVENT, ALLOWED_HOURS_CENTRAL: '0', ...envOverrides },
    )
    assert.equal(response.status, 200)
    return JSON.parse(await kv.get(EVENT))
  } finally { globalThis.fetch = originalFetch }
}

// A Page token IS resolvable (GET /{page-id} returns access_token), so the carousel
// crosspost is allowed to proceed.
function carouselFetch({ photoIds = ['fb-photo-1', 'fb-photo-2'], feedId = 'fb-feed-post', captured = [] } = {}) {
  let photoCall = 0
  return async (input, init = {}) => {
    const url = new URL(String(input))
    const method = init.method || 'GET'
    const body = init.body instanceof URLSearchParams ? init.body : new URLSearchParams()
    captured.push({ method, path: url.pathname, body: Object.fromEntries(body) })

    if (method === 'GET' && url.pathname.endsWith('/1083438888196332')) {
      return Response.json({ access_token: 'flickday-page-token' })
    }
    if (method === 'POST' && url.pathname.endsWith('/17841474039989310/media')) {
      return Response.json({ id: `ig-child-${captured.length}` })
    }
    if (method === 'POST' && url.pathname.endsWith('/17841474039989310/media_publish')) {
      return Response.json({ id: 'ig-media' })
    }
    if (method === 'GET' && /\/(ig-child|stub)/.test(url.pathname)) {
      return Response.json({ status_code: 'FINISHED' })
    }
    if (method === 'POST' && url.pathname.endsWith('/1083438888196332/photos')) {
      const id = photoIds[photoCall++]
      return Response.json({ id })
    }
    if (method === 'POST' && url.pathname.endsWith('/1083438888196332/feed')) {
      return Response.json({ id: feedId })
    }
    throw new Error(`Unexpected Graph request: ${method} ${url}`)
  }
}

test('an undecided Collab carousel is not published by the Worker, even when scheduled and forced', async () => {
  const calls = []
  const queue = carouselQueue()
  queue.items[0].collab = { status: 'ask' }
  queue.items[0].collaborators = []
  const result = await runQueue(queue, async (input) => {
    calls.push(String(input))
    throw new Error('the undecided carousel must not reach Graph')
  })
  assert.deepEqual(calls, [])
  assert.equal(result.items[0].status, 'pending')
  assert.equal(result.items[0].facebook_status, 'pending')
})

test('Facebook carousel crosspost: uploads each child unpublished with alt text, then attaches them to one feed post', async () => {
  const captured = []
  const queue = await runQueue(carouselQueue(), carouselFetch({ captured }))
  const item = queue.items[0]

  assert.equal(item.facebook_status, 'posted')
  assert.equal(item.facebook_post_id, 'fb-feed-post')
  assert.deepEqual(item.facebook_photo_ids, ['fb-photo-1', 'fb-photo-2'])

  const photoCalls = captured.filter((c) => c.path.endsWith('/1083438888196332/photos'))
  assert.equal(photoCalls.length, 2)
  assert.equal(photoCalls[0].body.published, 'false')
  assert.equal(photoCalls[0].body.alt_text_custom, 'A player in a blue jersey sets the ball near the net.')
  assert.equal(photoCalls[1].body.alt_text_custom, 'A player in a black jersey digs a low ball on the court.')

  const feedCall = captured.find((c) => c.path.endsWith('/1083438888196332/feed'))
  assert.deepEqual(JSON.parse(feedCall.body['attached_media[0]']), { media_fbid: 'fb-photo-1' })
  assert.deepEqual(JSON.parse(feedCall.body['attached_media[1]']), { media_fbid: 'fb-photo-2' })
  assert.match(feedCall.body.message, /HS Girls VB/)
})

test('Instagram carousel children carry alt_text on their own containers', async () => {
  const captured = []
  const queue = await runQueue(carouselQueue(), carouselFetch({ captured }))
  const igMediaCalls = captured.filter((c) => c.path.endsWith('/17841474039989310/media') && c.body.is_carousel_item === 'true')
  assert.equal(igMediaCalls.length, 2)
  assert.equal(igMediaCalls[0].body.alt_text, 'A player in a blue jersey sets the ball near the net.')
  assert.equal(igMediaCalls[1].body.alt_text, 'A player in a black jersey digs a low ball on the court.')
  assert.equal(queue.items[0].status, 'posted')
})

test('school tags: user_tags rides the FIRST child\'s own container request, never the CAROUSEL parent; collaborators rides the parent, never a child', async () => {
  const queue = carouselQueue()
  delete queue.items[0].channels
  queue.items[0].channels = ['instagram'] // Facebook crosspost is irrelevant to this placement question
  queue.items[0].collaborators = ['nino.chavez.photo']
  queue.items[0].children[0].user_tags = [
    { username: 'nccwomensvb', x: 0.08, y: 0.92 },
    { username: 'mubigblue', x: 0.92, y: 0.92 },
  ]
  const captured = []
  const result = await runQueue(queue, carouselFetch({ captured }))
  assert.equal(result.items[0].status, 'posted')

  const childCalls = captured.filter((c) => c.path.endsWith('/17841474039989310/media') && c.body.is_carousel_item === 'true')
  assert.equal(childCalls.length, 2)
  assert.deepEqual(JSON.parse(childCalls[0].body.user_tags), [
    { username: 'nccwomensvb', x: 0.08, y: 0.92 },
    { username: 'mubigblue', x: 0.92, y: 0.92 },
  ])
  assert.equal(childCalls[1].body.user_tags, undefined, 'the second slide carries no tags')
  assert.equal(childCalls[0].body.collaborators, undefined, 'collaborators never rides a child request')

  const parentCall = captured.find((c) => c.path.endsWith('/17841474039989310/media') && c.body.media_type === 'CAROUSEL')
  assert.ok(parentCall, 'the parent CAROUSEL container request was made')
  assert.equal(parentCall.body.user_tags, undefined, 'Meta\'s Carousel Containers request syntax has no user_tags field')
  assert.deepEqual(JSON.parse(parentCall.body.collaborators), ['nino.chavez.photo'])
})

test('school tags: a Graph rejection of the tagged slide retries WITHOUT tags rather than failing the whole carousel', async () => {
  const queue = carouselQueue()
  delete queue.items[0].channels
  queue.items[0].channels = ['instagram']
  queue.items[0].children[0].user_tags = [{ username: 'nccwomensvb', x: 0.08, y: 0.92 }]
  const captured = []
  let rejectNext = true
  const fetchImpl = async (input, init = {}) => {
    const url = new URL(String(input))
    const method = init.method || 'GET'
    const body = init.body instanceof URLSearchParams ? init.body : new URLSearchParams()
    captured.push({ method, path: url.pathname, body: Object.fromEntries(body) })
    if (method === 'POST' && url.pathname.endsWith('/17841474039989310/media')) {
      if (body.get('user_tags') && rejectNext) {
        rejectNext = false
        return Response.json({ error: { message: 'Media could not be tagged with the specified user.' } }, { status: 400 })
      }
      return Response.json({ id: `ig-child-${captured.length}` })
    }
    if (method === 'POST' && url.pathname.endsWith('/17841474039989310/media_publish')) return Response.json({ id: 'ig-media' })
    if (method === 'GET' && /\/ig-child-/.test(url.pathname)) return Response.json({ status_code: 'FINISHED' })
    throw new Error(`Unexpected Graph request: ${method} ${url}`)
  }
  const result = await runQueue(queue, fetchImpl)
  assert.equal(result.items[0].status, 'posted', 'the post still succeeds even though one slide\'s tags were rejected')
  assert.match(result.items[0].school_tags_publish_error, /could not be tagged/)

  const taggedAttempts = captured.filter((c) => c.path.endsWith('/17841474039989310/media') && c.body.user_tags)
  assert.equal(taggedAttempts.length, 1, 'the tagged attempt was made exactly once, then not retried WITH tags again')
  const retryCall = captured.find((c, i) => i > captured.indexOf(taggedAttempts[0]) && c.path.endsWith('/17841474039989310/media') && c.body.is_carousel_item === 'true' && !c.body.user_tags)
  assert.ok(retryCall, 'the same slide was retried without user_tags')
})

test('a resumed carousel upload continues from the photo it already has, not from zero', async () => {
  const queue = carouselQueue()
  queue.items[0].facebook_status = 'building'
  queue.items[0].facebook_photo_ids = ['fb-photo-1'] // first child already uploaded by a prior run
  queue.items[0].status = 'posted' // Instagram side already done
  delete queue.items[0].channels
  queue.items[0].channels = ['facebook']

  const captured = []
  const result = await runQueue(queue, carouselFetch({ photoIds: ['fb-photo-2'], captured }))
  const photoCalls = captured.filter((c) => c.path.endsWith('/photos'))
  assert.equal(photoCalls.length, 1, 'only the missing second child should be uploaded')
  assert.deepEqual(result.items[0].facebook_photo_ids, ['fb-photo-1', 'fb-photo-2'])
  assert.equal(result.items[0].facebook_status, 'posted')
})

test('refuses the carousel crosspost outright when only the System User token is available, before uploading anything', async () => {
  const calls = []
  const fetchImpl = async (input, init = {}) => {
    const url = new URL(String(input))
    calls.push(`${init.method || 'GET'} ${url.pathname}`)
    // Neither the direct Page lookup nor /me/accounts resolves a Page token —
    // pageAccessToken() falls back to the System User token.
    if (url.pathname.endsWith('/1083438888196332')) return Response.json({ error: { message: 'no field' } }, { status: 400 })
    if (url.pathname.endsWith('/me/accounts')) return Response.json({ data: [] })
    if ((init.method || 'GET') === 'POST' && url.pathname.endsWith('/17841474039989310/media')) return Response.json({ id: 'ig-child' })
    if (url.pathname.endsWith('/17841474039989310/media_publish')) return Response.json({ id: 'ig-media' })
    if ((init.method || 'GET') === 'GET' && url.pathname.endsWith('/ig-child')) return Response.json({ status_code: 'FINISHED' })
    throw new Error(`Unexpected Graph request that should never have been reached: ${url}`)
  }
  const queue = await runQueue(carouselQueue(), fetchImpl)
  const item = queue.items[0]
  assert.equal(item.facebook_status, 'error')
  assert.match(item.facebook_error, /needs a Page access token/)
  assert.ok(!calls.some((c) => c.includes('/photos')), 'no photo was uploaded once the fallback was detected')
  assert.equal(item.status, 'posted', 'Instagram still succeeds independently')
})

// --------------------------------------------------------------- hold/veto

test('a held gallery-announce item posts to neither Instagram nor Facebook before holdUntil, even forced', async () => {
  const queue = carouselQueue()
  queue.items[0].status = 'held'
  queue.items[0].facebook_status = 'held'
  queue.items[0].holdUntil = new Date(Date.now() + 3600_000).toISOString()
  const calls = []
  const fetchImpl = async (input) => { calls.push(String(input)); throw new Error('should not be called') }
  const result = await runQueue(queue, fetchImpl)
  assert.deepEqual(calls, [])
  assert.equal(result.items[0].status, 'held')
  assert.equal(result.items[0].facebook_status, 'held')
})

test('a held item posts once holdUntil has passed', async () => {
  const queue = carouselQueue()
  queue.items[0].status = 'held'
  queue.items[0].facebook_status = 'held'
  queue.items[0].holdUntil = new Date(Date.now() - 1000).toISOString()
  const result = await runQueue(queue, carouselFetch())
  assert.equal(result.items[0].status, 'posted')
  assert.equal(result.items[0].facebook_status, 'posted')
})

test('a vetoed item never posts to either destination, even after holdUntil and even forced', async () => {
  const queue = carouselQueue()
  queue.items[0].status = 'vetoed'
  queue.items[0].facebook_status = 'vetoed'
  queue.items[0].holdUntil = new Date(Date.now() - 1000).toISOString()
  const calls = []
  const fetchImpl = async (input) => { calls.push(String(input)); throw new Error('should not be called') }
  const result = await runQueue(queue, fetchImpl)
  assert.deepEqual(calls, [])
  assert.equal(result.items[0].status, 'vetoed')
  assert.equal(result.items[0].facebook_status, 'vetoed')
})

test('a vetoed in-flight (building) item is not resumed', async () => {
  const queue = carouselQueue()
  queue.items[0].status = 'vetoed'
  queue.items[0].ig_container_id = 'stray-container'
  queue.items[0].facebook_status = 'vetoed'
  const calls = []
  const fetchImpl = async (input) => { calls.push(String(input)); throw new Error('should not be called') }
  const result = await runQueue(queue, fetchImpl)
  assert.deepEqual(calls, [])
  assert.equal(result.items[0].ig_container_id, 'stray-container', 'left untouched, not rebuilt or published')
})

// ------------------------------------------------------------ seed-kv append

test('appendPayload: a new local item is added; nothing about an existing live item changes', () => {
  const live = {
    event: 'gallery-announce', meta: { route: { reason: 'r', approved: '2026-09-25', accounts: ['flickday'] } },
    items: [{ id: 'album-1', status: 'posted', ig_media_id: 'ig-media-1' }],
  }
  const local = { event: 'gallery-announce', items: [
    { id: 'album-1', status: 'held', holdUntil: '2026-09-30T00:00:00Z' }, // stale local copy of an already-posted item
    { id: 'album-2', status: 'held', holdUntil: '2026-09-30T00:00:00Z' }, // the new one
  ] }
  const { queue, added } = appendPayload(live, local)
  assert.deepEqual(added, ['album-2'])
  assert.deepEqual(queue.items.map((it) => it.id), ['album-1', 'album-2'])
  assert.equal(queue.items[0].status, 'posted', 'the live item is untouched, not overwritten by the stale local held copy')
  assert.equal(queue.items[0].ig_media_id, 'ig-media-1')
  assert.equal(queue.items[1].status, 'held')
  assert.equal(queue.meta.route.reason, 'r', 'meta.route is preserved from the live queue')
})

test('appendPayload: an empty live queue just adopts every local item', () => {
  const local = { items: [{ id: 'album-1' }, { id: 'album-2' }] }
  const { queue, added } = appendPayload({ items: [] }, local)
  assert.deepEqual(added, ['album-1', 'album-2'])
  assert.equal(queue.items.length, 2)
})

test('appendPayload: nothing new to add when every local id is already live', () => {
  const live = { items: [{ id: 'album-1', status: 'posted' }] }
  const local = { items: [{ id: 'album-1', status: 'held' }] }
  const { queue, added } = appendPayload(live, local)
  assert.deepEqual(added, [])
  assert.deepEqual(queue.items, live.items)
})

// ------------------------------------------------------------- seed-kv veto

test('seed-kv veto(): sets status/facebook_status to vetoed on the live item, leaves other items alone', () => {
  const live = { meta: { route: { reason: 'r', approved: '2026-09-25', accounts: ['flickday'] } },
    items: [
      { id: 'album-1-gallery-announce', status: 'held', facebook_status: 'held', holdUntil: '2026-09-30T00:00:00Z' },
      { id: 'album-2-gallery-announce', status: 'pending', facebook_status: 'pending' },
    ] }
  const { queue } = veto(live, ['album-1-gallery-announce'], 'wrong series')
  const it = queue.items.find((i) => i.id === 'album-1-gallery-announce')
  assert.equal(it.status, 'vetoed')
  assert.equal(it.facebook_status, 'vetoed')
  assert.equal(it.veto_reason, 'wrong series')
  assert.equal(queue.items[1].status, 'pending', 'the other item is untouched')
  assert.equal(live.items[0].status, 'held', 'the input queue is not mutated')
})

test('seed-kv veto(): refuses an unknown id or an already-posted item', () => {
  const live = { items: [
    { id: 'album-1-gallery-announce', status: 'posted' },
  ] }
  assert.match(veto(live, ['album-1-gallery-announce']).refused, /already posted/)
  assert.match(veto(live, ['nope']).refused, /unknown id/)
})

test('seed-kv veto(): defaults the reason when none is given', () => {
  const live = { items: [{ id: 'x', status: 'held' }] }
  const { queue } = veto(live, ['x'])
  assert.equal(queue.items[0].veto_reason, 'vetoed by operator')
})

test('a vetoed item then runs through the Worker\'s own gate and posts to neither destination', async () => {
  const queue = carouselQueue()
  const { queue: vetoed } = veto(queue, ['gallery-announce-re7kho'], 'test fixture')
  const calls = []
  const fetchImpl = async (input) => { calls.push(String(input)); throw new Error('should not be called') }
  const result = await runQueue(vetoed, fetchImpl)
  assert.deepEqual(calls, [])
  assert.equal(result.items[0].status, 'vetoed')
  assert.equal(result.items[0].facebook_status, 'vetoed')
})

test('lostState: a vetoed live item counts as started — --replace cannot silently un-veto it back to held', () => {
  const live = { items: [{ id: 'x', status: 'vetoed', facebook_status: 'vetoed', veto_reason: 'r' }] }
  const localStillHeld = { items: [{ id: 'x', status: 'held', facebook_status: 'held', holdUntil: '2026-09-30T00:00:00Z' }] }
  assert.deepEqual(lostState(live, localStillHeld), ['x'], 'a local copy that forgot the veto must be refused by --replace')
})

test('lostState: the reverse (local newly vetoed, live still held) is NOT blocked — --replace can push a fresh veto to KV', () => {
  const live = { items: [{ id: 'x', status: 'held', facebook_status: 'held', holdUntil: '2026-09-30T00:00:00Z' }] }
  const localNowVetoed = { items: [{ id: 'x', status: 'vetoed', facebook_status: 'vetoed', veto_reason: 'r' }] }
  assert.deepEqual(lostState(live, localNowVetoed), [], 'held (not started) has nothing to lose, so pushing a new veto through is allowed')
})
