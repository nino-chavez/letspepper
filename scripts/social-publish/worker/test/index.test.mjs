import assert from 'node:assert/strict'
import test from 'node:test'
import worker from '../src/index.js'
import { seedPayload, lostState, revive } from '../../seed-kv.mjs'

const EVENT = 'test-event'

// A complete standing entry, as seed-kv.mjs copies it from graph-routes.json.
const ROUTE = {
  reason: 'Nino approved this test campaign for the Graph API',
  approved: '2026-09-21',
  accounts: ['letspepper'],
}

function queueWithItem() {
  return {
    event: EVENT,
    meta: { route: { ...ROUTE } },
    items: [
      {
        id: 'dual-image',
        account: 'letspepper',
        channels: ['instagram', 'facebook'],
        media_type: 'IMAGE',
        image_url: 'https://cdn.example.test/poblano.png',
        caption: 'Poblano Open · Saturday, August 1.',
        scheduledAt: '2026-07-25T12:00:00.000Z',
        status: 'pending',
        facebook_status: 'pending',
      },
    ],
  }
}

function queueWithReel() {
  return {
    event: EVENT,
    meta: { route: { ...ROUTE } },
    items: [
      {
        id: 'facebook-reel',
        account: 'letspepper',
        channels: ['facebook'],
        media_type: 'REELS',
        video_url: 'https://cdn.example.test/poblano.mp4',
        caption: 'Poblano Open · Saturday, August 1.',
        collaborators: ['flickday.media', 'nino.chavez.photo'],
        scheduledAt: '2026-07-25T12:00:00.000Z',
        status: 'pending',
        facebook_status: 'pending',
      },
    ],
  }
}

function fakeKv(queue) {
  const values = new Map([[EVENT, JSON.stringify(queue)]])
  return {
    async get(key) {
      return values.get(key) ?? null
    },
    async put(key, value) {
      values.set(key, value)
    },
  }
}

function graphFetch({ failFacebook = false, expectedPageBaseToken = 'system-token' } = {}) {
  return async (input, init = {}) => {
    const url = new URL(String(input))
    const method = init.method || 'GET'

    if (method === 'GET' && url.pathname.endsWith('/1121553257697663')) {
      assert.equal(url.searchParams.get('access_token'), expectedPageBaseToken)
      return Response.json({ access_token: 'page-token' })
    }
    if (method === 'POST' && url.pathname.endsWith('/17841475435692331/media')) {
      return Response.json({ id: 'ig-container' })
    }
    if (method === 'POST' && url.pathname.endsWith('/17841475435692331/media_publish')) {
      return Response.json({ id: 'ig-media' })
    }
    if (method === 'POST' && url.pathname.endsWith('/1121553257697663/photos')) {
      if (failFacebook) {
        return Response.json(
          { error: { message: 'Missing pages_manage_posts permission' } },
          { status: 403 },
        )
      }
      return Response.json({ id: 'fb-photo', post_id: 'fb-post' })
    }

    throw new Error(`Unexpected Graph request: ${method} ${url}`)
  }
}

function reelsFetch() {
  return async (input, init = {}) => {
    const url = new URL(String(input))
    const method = init.method || 'GET'
    const body = init.body instanceof URLSearchParams ? init.body : new URLSearchParams()

    if (method === 'GET' && url.pathname.endsWith('/1121553257697663')) {
      return Response.json({ access_token: 'page-token' })
    }
    if (method === 'POST' && url.pathname.endsWith('/1121553257697663/video_reels')) {
      if (body.get('upload_phase') === 'start') {
        return Response.json({
          video_id: 'fb-video',
          upload_url: 'https://rupload.facebook.com/video-upload/v25.0/fb-video',
        })
      }
      assert.equal(body.get('upload_phase'), 'finish')
      assert.equal(body.get('video_state'), 'PUBLISHED')
      return Response.json({ success: true })
    }
    if (method === 'POST' && url.hostname === 'rupload.facebook.com') {
      assert.equal(init.headers.file_url, 'https://cdn.example.test/poblano.mp4')
      return Response.json({ success: true })
    }
    if (method === 'POST' && url.pathname.endsWith('/fb-video/collaborators')) {
      return Response.json({
        success: true,
        invitation_link: `https://facebook.example.test/invite/${body.get('target_id')}`,
      })
    }

    throw new Error(`Unexpected Graph request: ${method} ${url}`)
  }
}

async function runQueue(queue, fetchImpl, envOverrides = {}) {
  const originalFetch = globalThis.fetch
  const kv = fakeKv(queue)
  globalThis.fetch = fetchImpl

  try {
    const response = await worker.fetch(
      new Request('https://worker.example.test/run?key=trigger&force=1'),
      {
        QUEUE: kv,
        IG_ACCESS_TOKEN: 'system-token',
        TRIGGER_KEY: 'trigger',
        ACTIVE_EVENTS: EVENT,
        ALLOWED_HOURS_CENTRAL: '0',
        ...envOverrides,
      },
    )
    assert.equal(response.status, 200)
    return JSON.parse(await kv.get(EVENT))
  } finally {
    globalThis.fetch = originalFetch
  }
}

test('records Instagram and Facebook success independently', async () => {
  const queue = await runQueue(
    queueWithItem(),
    graphFetch({ expectedPageBaseToken: 'facebook-system-token' }),
    { FB_ACCESS_TOKEN: 'facebook-system-token' },
  )
  const item = queue.items[0]

  assert.equal(item.status, 'posted')
  assert.equal(item.ig_media_id, 'ig-media')
  assert.equal(item.facebook_status, 'posted')
  assert.equal(item.facebook_post_id, 'fb-post')
})

test('an unscheduled item posts at noon and 5pm Central all year, and at no other hour', async (t) => {
  const item = { ...queueWithItem().items[0], channels: ['instagram'] }
  delete item.scheduledAt
  delete item.facebook_status
  const originalFetch = globalThis.fetch
  globalThis.fetch = graphFetch()
  t.after(() => { globalThis.fetch = originalFetch })
  t.mock.timers.enable({ apis: ['Date'] })
  for (const [now, posts] of [
    ['2026-07-15T17:00:00Z', true], ['2026-07-15T22:00:00Z', true], ['2026-07-15T18:00:00Z', false], // daylight time
    ['2026-12-15T18:00:00Z', true], ['2026-12-15T23:00:00Z', true], ['2026-12-15T17:00:00Z', false], ['2026-12-15T22:00:00Z', false], // standard time
  ]) {
    t.mock.timers.setTime(Date.parse(now))
    const kv = fakeKv({ event: EVENT, meta: { route: { ...ROUTE } }, items: [{ ...item }] })
    // No force, so the hour is the gate; the var is left unset, so the Worker uses the shared default.
    const res = await worker.fetch(new Request('https://worker.example.test/run?key=trigger'),
      { QUEUE: kv, IG_ACCESS_TOKEN: 'system-token', TRIGGER_KEY: 'trigger', ACTIVE_EVENTS: EVENT })
    assert.equal(res.status, 200)
    assert.equal(JSON.parse(await kv.get(EVENT)).items[0].status, posts ? 'posted' : 'pending', now)
  }
})

test('keeps legacy queue items Instagram-only', async () => {
  const original = queueWithItem()
  delete original.items[0].channels
  delete original.items[0].facebook_status

  const queue = await runQueue(original, async (input, init = {}) => {
    const url = new URL(String(input))
    const method = init.method || 'GET'

    if (method === 'POST' && url.pathname.endsWith('/17841475435692331/media')) {
      return Response.json({ id: 'ig-container' })
    }
    if (method === 'POST' && url.pathname.endsWith('/17841475435692331/media_publish')) {
      return Response.json({ id: 'ig-media' })
    }

    throw new Error(`Legacy item attempted an unexpected request: ${method} ${url}`)
  })
  const item = queue.items[0]

  assert.equal(item.status, 'posted')
  assert.equal(item.ig_media_id, 'ig-media')
  assert.equal(item.facebook_status, undefined)
  assert.equal(item.facebook_post_id, undefined)
})

test('keeps Instagram posted when Facebook publishing fails', async () => {
  const queue = await runQueue(queueWithItem(), graphFetch({ failFacebook: true }))
  const item = queue.items[0]

  assert.equal(item.status, 'posted')
  assert.equal(item.ig_media_id, 'ig-media')
  assert.equal(item.facebook_status, 'error')
  assert.match(item.facebook_error, /pages_manage_posts/)
})

test('uploads a hosted Facebook Reel and records Page collaborator invitations', async () => {
  const queue = await runQueue(queueWithReel(), reelsFetch())
  const item = queue.items[0]

  assert.equal(item.status, 'pending')
  assert.equal(item.facebook_status, 'posted')
  assert.equal(item.facebook_post_id, 'fb-video')
  assert.equal(item.facebook_uploaded, true)
  assert.deepEqual(
    item.facebook_collaborator_invites.map(({ target_id, status }) => ({ target_id, status })),
    [
      { target_id: '1083438888196332', status: 'invited' },
      { target_id: '739564079232058', status: 'invited' },
    ],
  )
})

// ---------------------------------------------------------------- route gate
// Every refusal case counts Graph requests and must see zero. The first case
// runs the same queue WITH a route through the same recorder and sees the
// publish, so a zero below means the gate held and not that the recorder was blind.

function recording(inner = graphFetch()) {
  const calls = []
  const fetchImpl = async (input, init = {}) => {
    calls.push(`${init.method || 'GET'} ${input}`)
    return inner(input, init)
  }
  return { calls, fetchImpl }
}

const ymd = (offsetDays) => new Date(Date.now() + offsetDays * 86_400_000).toISOString().slice(0, 10)

function withRoute(queue, route) {
  if (route === undefined) delete queue.meta
  else queue.meta = { route }
  return queue
}

async function assertRefused(queue, pattern) {
  const { calls, fetchImpl } = recording()
  const after = await runQueue(queue, fetchImpl)
  const item = after.items[0]
  assert.deepEqual(calls, [], 'a refused item must not reach the Graph API')
  assert.equal(item.status, 'error')
  assert.equal(item.facebook_status, 'error')
  assert.match(item.route_error, pattern)
  assert.equal(item.error, item.route_error)
  assert.equal(item.facebook_error, item.route_error)
  assert.equal(item.ig_media_id, undefined)
  return after
}

test('control: the recorder sees the publish when the route holds', async () => {
  const { calls, fetchImpl } = recording()
  const item = (await runQueue(queueWithItem(), fetchImpl)).items[0]
  assert.ok(calls.some((c) => c.includes('/media_publish')))
  assert.equal(item.status, 'posted')
  assert.equal(item.route_error, undefined)
})

test('refuses a queue written to KV with no meta.route', async () => {
  await assertRefused(withRoute(queueWithItem(), undefined), /carries no meta\.route/)
})

test('refuses an incomplete route: no approval date', async () => {
  const { approved, ...route } = ROUTE
  await assertRefused(withRoute(queueWithItem(), route), /incomplete/)
})

test('refuses an incomplete route: a malformed date, empty accounts, a blank reason', async () => {
  await assertRefused(withRoute(queueWithItem(), { ...ROUTE, approved: 'yesterday' }), /incomplete/)
  await assertRefused(withRoute(queueWithItem(), { ...ROUTE, accounts: [] }), /incomplete/)
  await assertRefused(withRoute(queueWithItem(), { ...ROUTE, reason: '  ' }), /incomplete/)
  await assertRefused(withRoute(queueWithItem(), { ...ROUTE, expires: 'soon' }), /incomplete/)
})

test('refuses an item whose account the route does not list', async () => {
  await assertRefused(withRoute(queueWithItem(), { ...ROUTE, accounts: ['flickday'] }), /does not list account "letspepper"/)
})

test('refuses once the route has expired, and honours its last day', async () => {
  await assertRefused(withRoute(queueWithItem(), { ...ROUTE, expires: ymd(-2) }), /expired/)
  const item = (await runQueue(withRoute(queueWithItem(), { ...ROUTE, expires: ymd(0) }), graphFetch())).items[0]
  assert.equal(item.status, 'posted')
})

test('refuses an in-flight container with no route: the resume path cannot reach media_publish', async () => {
  const queue = withRoute(queueWithItem(), undefined)
  Object.assign(queue.items[0], { status: 'building', ig_container_id: 'ig-container', channels: ['instagram'] })
  delete queue.items[0].facebook_status
  const { calls, fetchImpl } = recording()
  const item = (await runQueue(queue, fetchImpl)).items[0]
  assert.deepEqual(calls, [])
  assert.equal(item.status, 'error')
  assert.match(item.route_error, /carries no meta\.route/)
})

test('refuses a Facebook-only Reel without touching Instagram state', async () => {
  const { calls, fetchImpl } = recording(reelsFetch())
  const item = (await runQueue(withRoute(queueWithReel(), undefined), fetchImpl)).items[0]
  assert.deepEqual(calls, [])
  assert.equal(item.status, 'pending') // never an Instagram destination
  assert.equal(item.facebook_status, 'error')
  assert.match(item.facebook_error, /no meta\.route/)
})

test('a refused item stays refused when a route is added later', async () => {
  const refused = await assertRefused(withRoute(queueWithItem(), undefined), /no meta\.route/)
  refused.meta = { route: { ...ROUTE } }
  const { calls, fetchImpl } = recording()
  const item = (await runQueue(refused, fetchImpl)).items[0]
  assert.deepEqual(calls, [], 'a terminal error is re-opened with seed-kv --revive, not by the next seed')
  assert.equal(item.status, 'error')
})

test('/status reports each event route and how many items it refused', async () => {
  const originalFetch = globalThis.fetch
  globalThis.fetch = recording().fetchImpl
  try {
    const env = { QUEUE: fakeKv(withRoute(queueWithItem(), undefined)), IG_ACCESS_TOKEN: 'system-token',
      TRIGGER_KEY: 'trigger', ACTIVE_EVENTS: EVENT, ALLOWED_HOURS_CENTRAL: '0' }
    const status = async () => (await worker.fetch(new Request('https://worker.example.test/status?key=trigger'), env)).json()
    assert.equal((await status()).events[EVENT].route, 'none')
    await worker.fetch(new Request('https://worker.example.test/run?key=trigger&force=1'), env)
    const after = (await status()).events[EVENT]
    assert.equal(after.route_refused, 1)
    const q = JSON.parse(await env.QUEUE.get(EVENT))
    q.meta = { route: { ...ROUTE } }
    await env.QUEUE.put(EVENT, JSON.stringify(q))
    assert.deepEqual((await status()).events[EVENT].route, { approved: ROUTE.approved, accounts: ROUTE.accounts, expires: null })
  } finally {
    globalThis.fetch = originalFetch
  }
})

// ------------------------------------------------------------------ seed-kv
// The seeding step copies the tracked entry; it never invents one.

const routesWith = (entry) => ({ events: { [EVENT]: entry } })

test('seed-kv copies the graph-routes.json entry into meta.route, and the Worker accepts it', async () => {
  const bare = withRoute(queueWithItem(), undefined)
  const { payload, refused } = seedPayload(bare, EVENT, routesWith({ ...ROUTE, note: 'not part of the shape' }))
  assert.equal(refused, undefined)
  assert.deepEqual(payload.meta.route, ROUTE)
  assert.equal(bare.meta, undefined, 'the source queue is not mutated')
  const item = (await runQueue(payload, graphFetch())).items[0]
  assert.equal(item.status, 'posted')
})

// media_types (2026-09-26, gallery-announce companion Story): the Worker cannot read
// graph-routes.json at all, so this field's only path from Nino's approval to the deployed
// queue is through here. Dropping it (as an earlier draft of seedPayload() did, by
// destructuring only reason/approved/accounts/expires) would mean an approval that LOOKS
// complete in the tracked file could never actually reach the Worker.
test('seed-kv copies media_types through into meta.route when the entry carries one, and the Worker then honors it', async () => {
  const q = withRoute(queueWithItem(), undefined)
  q.items[0].media_type = 'STORIES'
  q.items[0].channels = ['instagram'] // Stories have no Facebook crosspost in this pipeline
  q.items[0].image_url = 'https://cdn.example.test/story.png'
  const entry = { ...ROUTE, media_types: ['IMAGE', 'STORIES'] }
  const { payload, refused } = seedPayload(q, EVENT, routesWith(entry))
  assert.equal(refused, undefined)
  assert.deepEqual(payload.meta.route.media_types, ['IMAGE', 'STORIES'])
  // A minimal STORIES-capable stub (IMAGE containers skip pollStatus entirely, so graphFetch()'s
  // existing handlers don't cover the GET status poll a non-IMAGE container needs).
  const storiesFetch = async (input, init = {}) => {
    const url = new URL(String(input))
    const method = init.method || 'GET'
    if (method === 'POST' && url.pathname.endsWith('/17841475435692331/media')) return Response.json({ id: 'ig-story-container' })
    if (method === 'GET' && url.pathname.endsWith('/ig-story-container')) return Response.json({ status_code: 'FINISHED' })
    if (method === 'POST' && url.pathname.endsWith('/media_publish')) return Response.json({ id: 'ig-story-media' })
    throw new Error(`Unexpected Graph request: ${method} ${url}`)
  }
  const item = (await runQueue(payload, storiesFetch)).items[0]
  assert.equal(item.status, 'posted', 'the Story actually published once media_types covered it')
})

test('seed-kv refuses without a complete, current entry naming every account', () => {
  const q = withRoute(queueWithItem(), undefined)
  assert.match(seedPayload(q, EVENT, { events: {} }).refused, /no complete entry/)
  assert.match(seedPayload(q, EVENT, routesWith({ ...ROUTE, approved: undefined })).refused, /no complete entry/)
  assert.match(seedPayload(q, EVENT, routesWith({ ...ROUTE, expires: ymd(-2) })).refused, /expired/)
  assert.match(seedPayload(q, EVENT, routesWith({ ...ROUTE, accounts: ['flickday'] })).refused, /does not list "letspepper"/)
  assert.equal(seedPayload(q, 'adhoc', { events: { adhoc: ROUTE } }).payload, undefined, 'the adhoc ledger never gets a standing route')
})

test('seed-kv --replace is refused when the local copy would forget what the Worker published', () => {
  const live = queueWithItem()
  Object.assign(live.items[0], { status: 'posted', ig_media_id: 'ig-media', facebook_status: 'posted', facebook_post_id: 'fb-post' })
  const extra = { ...queueWithItem().items[0], id: 'not-started' }
  live.items.push(extra)
  assert.deepEqual(lostState(live, queueWithItem()), ['dual-image'], 'a stale local "pending" loses the posted state')
  assert.deepEqual(lostState(live, { items: [] }), ['dual-image'], 'dropping a posted item loses it too')
  assert.deepEqual(lostState(live, structuredClone(live)), [], 'a local copy that carries the state is fine')
  assert.deepEqual(lostState({ items: [extra] }, { items: [] }), [], 'an item the Worker never started carries nothing to lose')
})

test('seed-kv --revive re-opens a route refusal, and the Worker then publishes it', async () => {
  const refused = await assertRefused(withRoute(queueWithItem(), undefined), /no meta\.route/)
  assert.match(revive(refused, ['nope']).refused, /not route-refused/)
  const { queue } = revive(refused, ['dual-image'])
  assert.equal(refused.items[0].status, 'error', 'the input is not mutated')
  assert.equal(queue.items[0].status, 'pending')
  assert.equal(queue.items[0].facebook_status, 'pending')
  assert.equal(queue.items[0].route_error, undefined)
  const item = (await runQueue(seedPayload(queue, EVENT, routesWith(ROUTE)).payload, graphFetch())).items[0]
  assert.equal(item.status, 'posted')
  assert.equal(item.facebook_status, 'posted')
})

test('seed-kv --revive leaves a Graph error terminal', () => {
  const q = queueWithItem()
  Object.assign(q.items[0], { status: 'error', error: 'container ERROR', facebook_status: 'error', facebook_error: 'no route: x', route_error: 'no route: x' })
  const item = revive(q, ['dual-image']).queue.items[0]
  assert.equal(item.status, 'error')
  assert.equal(item.facebook_status, 'pending')
})

// --- revive() cascades to a linked companion Story (code review 2026-09-26) -----------------
// Without this, reviving a gallery-announce carousel that had been route-refused left its
// Story stranded in `error` — blocked ONLY by linkedItemBlock() because the carousel hadn't
// posted, never revived unless named separately (easy to forget).

test('seed-kv --revive: reviving a carousel also revives its Story, when the Story was blocked ONLY by the linked-item gate', () => {
  const q = {
    items: [
      { id: 'carousel', account: 'letspepper', status: 'error', error: 'no route: x', route_error: 'no route: x' },
      { id: 'story', account: 'letspepper', linked_item_id: 'carousel', status: 'error', error: 'its linked post failed to publish', route_error: 'its linked post failed to publish' },
    ],
  }
  const { queue, cascaded } = revive(q, ['carousel'])
  assert.deepEqual(cascaded, ['story'])
  assert.equal(queue.items.find((i) => i.id === 'carousel').status, 'pending')
  const story = queue.items.find((i) => i.id === 'story')
  assert.equal(story.status, 'pending')
  assert.equal(story.route_error, undefined)
})

test('seed-kv --revive: does NOT cascade to a Story refused for its OWN reason (e.g. missing media_types) — that needs its own revive', () => {
  const q = {
    items: [
      { id: 'carousel', account: 'letspepper', status: 'error', error: 'no route: x', route_error: 'no route: x' },
      { id: 'story', account: 'letspepper', linked_item_id: 'carousel', status: 'error', error: 'no route: ... does not cover STORIES items ...', route_error: 'no route: ... does not cover STORIES items ...' },
    ],
  }
  const { queue, cascaded } = revive(q, ['carousel'])
  assert.deepEqual(cascaded, [])
  assert.equal(queue.items.find((i) => i.id === 'story').status, 'error', 'the Story\'s own refusal reason is untouched by reviving the carousel')
})

test('seed-kv --revive: reviving just the Story does not cascade back to (or require) the carousel', () => {
  const q = {
    items: [
      { id: 'carousel', account: 'letspepper', status: 'posted' },
      { id: 'story', account: 'letspepper', linked_item_id: 'carousel', status: 'error', error: 'no route: x', route_error: 'no route: x' },
    ],
  }
  const { queue, cascaded } = revive(q, ['story'])
  assert.deepEqual(cascaded, [])
  assert.equal(queue.items.find((i) => i.id === 'story').status, 'pending')
})

test('an Instagram-less item left building is not resumed through Instagram', async () => {
  const q = queueWithItem()
  Object.assign(q.items[0], { channels: ['facebook'], status: 'building', ig_container_id: 'stray', facebook_status: 'posted' })
  const { calls, fetchImpl } = recording()
  const item = (await runQueue(q, fetchImpl)).items[0]
  assert.deepEqual(calls, [])
  assert.equal(item.route_error, undefined)
})

test('a saved container whose status check is throttled goes terminal, never rebuilt', async () => {
  // Graph returns throttles as HTTP 400. The Worker reuses ig_container_id and has
  // no rebuild path: any status-check failure must end the item, not build a second container.
  const q = queueWithReel()
  Object.assign(q.items[0], { channels: ['instagram'], status: 'building', ig_container_id: 'saved-container' })
  delete q.items[0].facebook_status
  const { calls, fetchImpl } = recording(async () =>
    Response.json({ error: { message: 'Application request limit reached', code: 4 } }, { status: 400 }))
  const item = (await runQueue(q, fetchImpl)).items[0]
  assert.equal(calls.length, 1, 'one status check, then stop')
  assert.match(calls[0], /^GET .*\/saved-container\?/)
  assert.ok(!calls.some((c) => c.includes('/media')), 'no new container, no publish')
  assert.equal(item.ig_container_id, 'saved-container')
  assert.equal(item.status, 'error')
  assert.match(item.error, /request limit/)
})

function partnerReel({ coverFile = true, coverUrl = true } = {}) {
  const q = queueWithItem()
  q.meta.route.accounts = ['630']
  q.items = [{
    id: '630-coaching', account: '630', channels: ['instagram'],
    media_type: 'REELS', video_url: 'https://cdn.example.test/coaching.mp4',
    caption: 'Find your contact point.\n\n@nick_maruyama',
    collaborators: ['nick_maruyama'], scheduledAt: '2000-01-01T15:00:00Z',
    ...(coverFile ? { cover_file: '/approved/cover.jpg' } : {}),
    ...(coverUrl ? { cover_url: 'https://cdn.example.test/approved-cover.jpg' } : {}),
    thumb_offset: 1200, status: 'pending',
  }]
  return q
}

function partnerGraphFetch(requests) {
  return async (input, init = {}) => {
    const url = new URL(String(input))
    const body = init.body instanceof URLSearchParams ? init.body : url.searchParams
    requests.push({ path: url.pathname, params: Object.fromEntries(body) })
    assert.equal(body.get('access_token'), 'partner-token')
    if (url.pathname.endsWith('/17841411569230130/media')) return Response.json({ id: 'partner-container' })
    if (url.pathname.endsWith('/partner-container')) return Response.json({ status_code: 'FINISHED' })
    if (url.pathname.endsWith('/17841411569230130/media_publish')) return Response.json({ id: 'partner-media' })
    if (url.pathname.endsWith('/partner-media')) return Response.json({ permalink: 'https://instagram.example.test/p/coaching' })
    throw new Error(`Unexpected partner request: ${url.pathname}`)
  }
}

test('630 Reel uses its partner credential, approved cover and Nick collaborator', async () => {
  const requests = []
  const q = await runQueue(partnerReel(), partnerGraphFetch(requests), { IG_630_ACCESS_TOKEN: 'partner-token' })
  assert.equal(q.items[0].status, 'posted')
  assert.equal(q.items[0].ig_media_id, 'partner-media')
  const create = requests.find(r => r.path.endsWith('/17841411569230130/media'))
  assert.equal(create.params.cover_url, 'https://cdn.example.test/approved-cover.jpg')
  assert.equal(create.params.thumb_offset, undefined)
  assert.deepEqual(JSON.parse(create.params.collaborators), ['nick_maruyama'])
  assert.equal(create.params.caption, q.items[0].caption)
})

test('630 scheduler attaches the exact selected music and preserves it with the container', async () => {
  const q = partnerReel()
  const audio = { audio_id: '123456789', audio_volume: 60, video_volume: 35 }
  q.items[0].audio_configuration = audio
  const requests = []
  const result = await runQueue(q, partnerGraphFetch(requests), { IG_630_ACCESS_TOKEN: 'partner-token' })
  assert.equal(result.items[0].status, 'posted')
  const create = requests.find(r => r.path.endsWith('/17841411569230130/media'))
  assert.deepEqual(JSON.parse(create.params.audio_configuration), audio)
  assert.equal(result.items[0].ig_container_audio_configuration, create.params.audio_configuration)
})

test('630 scheduler refuses changed music on a saved container before Graph', async () => {
  const q = partnerReel()
  Object.assign(q.items[0], { ig_container_id: 'saved', status: 'building', audio_configuration: { audio_id: '456' }, ig_container_audio_configuration: JSON.stringify({ audio_id: '123' }) })
  let calls = 0
  const result = await runQueue(q, async () => { calls++; throw new Error('must not call Graph') }, { IG_630_ACCESS_TOKEN: 'partner-token' })
  assert.equal(calls, 0)
  assert.equal(result.items[0].status, 'error')
  assert.match(result.items[0].error, /different Instagram audio/)
})

test('scheduler resumes a CLI music container explicitly handed off as building, without recreating it', async () => {
  const q = partnerReel()
  const audio = { audio_id: '123456789', audio_volume: 60, video_volume: 35 }
  Object.assign(q.items[0], { status: 'building', ig_container_id: 'partner-container', ig_container_audio_configuration: JSON.stringify(audio), audio_configuration: audio })
  const requests = []
  const result = await runQueue(q, partnerGraphFetch(requests), { IG_630_ACCESS_TOKEN: 'partner-token' })
  assert.equal(result.items[0].status, 'posted')
  assert.equal(requests.filter(r => r.path.endsWith('/17841411569230130/media')).length, 0)
  assert.equal(requests.filter(r => r.path.endsWith('/17841411569230130/media_publish')).length, 1)
})

test('CLI prepared status remains an unpublished hold, even with a valid music marker', async () => {
  const q = partnerReel()
  const audio = { audio_id: '123456789' }
  Object.assign(q.items[0], { status: 'prepared', ig_container_id: 'partner-container', ig_container_audio_configuration: JSON.stringify(audio), audio_configuration: audio })
  let calls = 0
  const result = await runQueue(q, async () => { calls++; throw new Error('must not call Graph') }, { IG_630_ACCESS_TOKEN: 'partner-token' })
  assert.equal(calls, 0)
  assert.equal(result.items[0].status, 'prepared')
})

test('building a fresh silent-catalog container clears an obsolete music marker', async () => {
  const q = partnerReel()
  q.items[0].ig_container_audio_configuration = JSON.stringify({ audio_id: 'old-track' })
  const requests = []
  const result = await runQueue(q, partnerGraphFetch(requests), { IG_630_ACCESS_TOKEN: 'partner-token' })
  assert.equal(result.items[0].status, 'posted')
  assert.equal(result.items[0].ig_container_audio_configuration, undefined)
  assert.equal(requests.find(r => r.path.endsWith('/17841411569230130/media')).params.audio_configuration, undefined)
})

test('catalog music cannot silently disappear on a Facebook crosspost', async () => {
  const q = partnerReel()
  q.meta.route.accounts = ['letspepper']
  q.items[0].account = 'letspepper'
  Object.assign(q.items[0], { channels: ['instagram', 'facebook'], facebook_status: 'pending', audio_configuration: { audio_id: '123' } })
  let calls = 0
  const result = await runQueue(q, async () => { calls++; throw new Error('must not call Graph') }, { IG_630_ACCESS_TOKEN: 'partner-token' })
  assert.equal(calls, 0)
  assert.match(result.items[0].error, /separate Facebook item/)
  assert.match(result.items[0].facebook_error, /separate Facebook item/)
})

test('630 missing partner credential fails before Graph instead of using the owned token', async () => {
  let calls = 0
  const q = await runQueue(partnerReel(), async () => { calls++; throw new Error('must not call Graph') })
  assert.equal(calls, 0)
  assert.equal(q.items[0].status, 'error')
  assert.match(q.items[0].error, /missing IG_630_ACCESS_TOKEN/)
})

test('630 requested but unhosted cover fails instead of choosing a random frame', async () => {
  let calls = 0
  const q = await runQueue(partnerReel({ coverUrl: false }), async () => { calls++; throw new Error('must not call Graph') }, { IG_630_ACCESS_TOKEN: 'partner-token' })
  assert.equal(calls, 0)
  assert.equal(q.items[0].status, 'error')
  assert.match(q.items[0].error, /cover has not been uploaded/)
})

test('explicit Reel frame offset is preserved when no custom cover is requested', async () => {
  const requests = []
  const q = await runQueue(partnerReel({ coverFile: false, coverUrl: false }), partnerGraphFetch(requests), { IG_630_ACCESS_TOKEN: 'partner-token' })
  assert.equal(q.items[0].status, 'posted')
  const create = requests.find(r => r.path.endsWith('/17841411569230130/media'))
  assert.equal(create.params.thumb_offset, '1200')
  assert.equal(create.params.cover_url, undefined)
})
