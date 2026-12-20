/**
 * Route gate tests. Run: pnpm test:social  (node --test scripts/social-publish/test/)
 *
 * The subprocess tests run the REAL publisher scripts, copied into a throwaway
 * root so every path they resolve from their own location — the queue, the
 * approval list, the copy audit's root — lands in the sandbox. Nothing here
 * reads or writes the repo's live queue/, and GRAPH_BASE points at a local
 * stub that records every request, so no test can reach Meta even if the gate
 * is broken. The token is a fixed non-credential string.
 *
 * The first test is a replay of the 2026-09-21 incident: a hand-written queue
 * file for an ad hoc five-photo Collab carousel, published with
 * `post-reels.mjs --event … --count 1 --id …`. It must now stop before the
 * first request. The "control" test proves the stub would have seen the
 * publish, so a zero request count means the gate held and not that the
 * harness was blind.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import http from 'node:http'
import { createHash } from 'node:crypto'
import { spawn } from 'node:child_process'
import { mkdtempSync, mkdirSync, cpSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  checkRoute, hasStandingRoute, hasReceipt, cleanReason, makeReceipt, digestOf, refusal, REFUSED, RECEIPT_TTL_HOURS,
  standingEntry,
} from '../route-gate.mjs'
import { coversMediaType } from '../route-shape.mjs'
import {createReviewPackage,digestOfPackage,makeHostedBinding} from '../review-package.mjs'
import { carouselChildParams, carouselParentParams } from '../carousel-container-params.mjs'
import { PUBLISHER_FILES, TOOL_LIB_FILES } from './publisher-files.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const SOCIAL = join(HERE, '..')
const REPO = join(SOCIAL, '..', '..')
const EVENT = 'breeze-men-20260920'
const ITEM_ID = 'breeze-men-20260920-carousel'

// The incident item as it stood at 12:12 on 2026-09-21: hosted, pending, no receipt.
const incidentQueue = () => ({
  event: EVENT,
  items: [{
    id: ITEM_ID,
    account: 'flickday',
    media_type: 'CAROUSEL',
    caption: '630 Breeze men’s tryouts on September 20. Swings, digs, and the moments between reps.\n\nPhotos: Nino Chavez / Flickday Media.',
    children: [1, 2, 3, 4, 5].map((n) => ({ image_url: `https://media.invalid/${EVENT}/0${n}.jpg` })),
    user_tags: [],
    collaborators: ['nino.chavez.photo'],
    scheduledAt: '2026-09-21T17:00:00.000Z',
    status: 'pending',
  }],
})

// The incident item plus n-1 siblings, all due: the shape of a backlog.
// `receiptAt`: give every item a valid receipt recorded at that time, bound to the item as it stands.
const REASON = 'Nino asked for the API on this one'
const receiptFor = (item, at = new Date(), account) => makeReceipt(REASON, 'test', at, digestOf(item, account, EVENT))
const backlog = (n, receiptAt) => {
  const q = incidentQueue(); const [first] = q.items
  q.items = Array.from({ length: n }, (_, i) => {
    const item = { ...first, id: `${EVENT}-${i + 1}` }
    return receiptAt ? { ...item, route: receiptFor(item, receiptAt) } : item
  })
  return q
}

function sandbox({ routes = { events: {} }, queue = incidentQueue() } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'route-gate-'))
  const social = join(root, 'scripts', 'social-publish')
  mkdirSync(join(social, 'queue'), { recursive: true })
  mkdirSync(join(root, 'tools', 'lib'), { recursive: true })
  for (const f of PUBLISHER_FILES) cpSync(join(SOCIAL, f), join(social, f))
  for (const f of TOOL_LIB_FILES) cpSync(join(REPO, 'tools', 'lib', f), join(root, 'tools', 'lib', f))
  cpSync(join(REPO, 'reader-contract.json'), join(root, 'reader-contract.json'))
  writeFileSync(join(social, 'graph-routes.json'), JSON.stringify(routes, null, 2))
  if (queue) writeFileSync(join(social, 'queue', `${queue.event}.json`), JSON.stringify(queue, null, 2))
  return { root, social, queuePath: (e = EVENT) => join(social, 'queue', `${e}.json`), cleanup: () => rmSync(root, { recursive: true, force: true }) }
}

// Minimal Graph stand-in: enough of the container → status → publish flow to let a permitted run finish.
async function graphStub() {
  const seen = []
  const payloads = []
  const server = http.createServer((req, res) => {
    seen.push(`${req.method} ${req.url.split('?')[0]}`)
    let requestBody = ''
    req.on('data', (chunk) => { requestBody += chunk })
    req.on('end', () => payloads.push({ path: req.url.split('?')[0], params: Object.fromEntries(new URLSearchParams(requestBody)) }))
    if (req.url.includes('graph-is-down')) { res.writeHead(503, { 'content-type': 'application/json' }); return res.end('{"error":{"message":"unavailable","code":2}}') }
    if (req.url.includes('bad-param')) { res.writeHead(400, { 'content-type': 'application/json' }); return res.end('{"error":{"message":"Invalid parameter","code":100}}') }
    if (req.url.includes('throttled')) { res.writeHead(400, { 'content-type': 'application/json' }); return res.end('{"error":{"message":"Application request limit reached","code":4}}') }
    if (req.url.includes('no-such-container')) { res.writeHead(400, { 'content-type': 'application/json' }); return res.end('{"error":{"message":"Unsupported get request","code":100,"error_subcode":33}}') }
    const body = req.url.includes('media_publish') ? { id: 'stub-media-1' }
      : req.method === 'GET' ? { status_code: req.url.includes('already-live') ? 'PUBLISHED' : 'FINISHED' }
      : { id: `stub-container-${seen.length}` }
    res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(body))
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  return { seen, payloads, base: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((r) => server.close(r)) }
}

function run(script, args, { cwd, base, token = 'test-token-not-a-credential' }) {
  return new Promise((resolve, reject) => {
    const env = { ...process.env, GRAPH_BASE: base }
    if (token) env.IG_ACCESS_TOKEN = token; else delete env.IG_ACCESS_TOKEN
    const child = spawn(process.execPath, [script, ...args], {
      cwd, env, stdio: ['ignore', 'pipe', 'pipe'], // stdin closed: never inherit the runner's
    })
    let out = ''; let err = ''
    child.stdout.on('data', (d) => { out += d }); child.stderr.on('data', (d) => { err += d })
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error(`timeout: ${script}\n${out}\n${err}`)) }, 60_000)
    child.on('close', (code) => { clearTimeout(timer); resolve({ code, out, err }) })
  })
}

// --- the incident, replayed -------------------------------------------------

test('incident replay: an ad hoc Collab carousel with no route never reaches the Graph API', async () => {
  const sb = sandbox(); const graph = await graphStub()
  try {
    const before = readFileSync(sb.queuePath(), 'utf8')
    const r = await run(join(sb.social, 'post-reels.mjs'), ['--event', EVENT, '--count', '1', '--id', ITEM_ID], { cwd: sb.root, base: graph.base })
    assert.equal(r.code, REFUSED, `expected the route refusal exit code, got ${r.code}\n${r.out}\n${r.err}`)
    assert.deepEqual(graph.seen, [], 'the publisher made a Graph request before it had a route')
    assert.equal(readFileSync(sb.queuePath(), 'utf8'), before, 'a refused run must leave the queue file untouched')
    assert.match(r.err, /REFUSED — no approved Graph route for event "breeze-men-20260920"/)
    assert.match(r.err, /meta-publish/, 'the refusal has to name the skill that owns the routing decision')
    assert.match(r.err, /native Instagram/)
  } finally { await graph.close(); sb.cleanup() }
})

test('incident replay: the dry run is refused too, so it cannot pass where the live run would not', async () => {
  const sb = sandbox(); const graph = await graphStub()
  try {
    const r = await run(join(sb.social, 'post-reels.mjs'), ['--event', EVENT, '--count', '1', '--dry-run'], { cwd: sb.root, base: graph.base })
    assert.equal(r.code, REFUSED)
    assert.deepEqual(graph.seen, [])
    assert.doesNotMatch(r.out, /would post/)
  } finally { await graph.close(); sb.cleanup() }
})

test('incident replay: the refusal comes before the token check, so nobody fetches a credential for a post without a recorded route', async () => {
  const sb = sandbox(); const graph = await graphStub()
  try {
    const r = await run(join(sb.social, 'post-reels.mjs'), ['--event', EVENT, '--count', '1'], { cwd: sb.root, base: graph.base, token: null })
    assert.equal(r.code, REFUSED)
    assert.doesNotMatch(r.err, /IG_ACCESS_TOKEN/)
  } finally { await graph.close(); sb.cleanup() }
})

test('control: with a recorded one-off route the same item publishes, and the stub sees it', async () => {
  const sb = sandbox(); const graph = await graphStub()
  try {
    const reason = 'Nino: "run this one through the Graph publisher" (test fixture)'
    const r = await run(join(sb.social, 'post-reels.mjs'), ['--event', EVENT, '--count', '1', '--id', ITEM_ID, '--graph-route', reason], { cwd: sb.root, base: graph.base })
    assert.equal(r.code, 0, `${r.out}\n${r.err}`)
    assert.ok(graph.seen.some((s) => s.endsWith('/media_publish')), `the stub never saw a publish — the harness cannot vouch for the zero above. saw: ${graph.seen.join(', ')}`)
    const item = JSON.parse(readFileSync(sb.queuePath(), 'utf8')).items[0]
    assert.equal(item.status, 'posted')
    assert.equal(item.route.surface, 'graph')
    assert.equal(item.route.reason, reason, 'the reason stays on the ledger item as the route receipt')
    assert.match(item.route.via, /post-reels\.mjs --graph-route/)
  } finally { await graph.close(); sb.cleanup() }
})

test('carousel user_tags go to every image child, never the parent or a video child', () => {
  const q = incidentQueue()
  const item = q.items[0]
  item.user_tags = [{ username: 'nccwomensvb', x: 0.08, y: 0.92 }]
  item.children = [
    { media_type: 'IMAGE', image_url: 'https://media.invalid/first.jpg', user_tags: [{ username: 'first-slide', x: 0.5, y: 0.5 }] },
    { media_type: 'VIDEO', video_url: 'https://media.invalid/interlude.mp4' },
    { media_type: 'IMAGE', image_url: 'https://media.invalid/last.jpg' },
  ]
  const childRequests = item.children.map((child) => carouselChildParams(item, child))
  const imageChildRequests = childRequests.filter((params) => params.image_url)
  assert.equal(imageChildRequests.length, 2)
  assert.deepEqual(JSON.parse(imageChildRequests[0].user_tags), item.children[0].user_tags, 'a child-specific tag list wins, matching the Worker')
  assert.deepEqual(JSON.parse(imageChildRequests[1].user_tags), item.user_tags, 'a legacy item-level tag list reaches every untagged image child')
  assert.equal(childRequests.find((params) => params.media_type === 'VIDEO').user_tags, undefined)
  const parentParams = carouselParentParams(item, ['child-1', 'child-2', 'child-3'])
  assert.equal(parentParams.user_tags, undefined)
  assert.deepEqual(JSON.parse(parentParams.collaborators), item.collaborators)
})

test('a standing route in graph-routes.json lets a campaign publish several items with no per-post reason', async () => {
  const routes = { events: { [EVENT]: { reason: 'test fixture: scheduled drip approved by Nino', approved: '2026-09-21', accounts: ['flickday'] } } }
  const sb = sandbox({ routes, queue: backlog(2) }); const graph = await graphStub()
  try {
    const r = await run(join(sb.social, 'post-reels.mjs'), ['--event', EVENT, '--count', '2'], { cwd: sb.root, base: graph.base })
    assert.equal(r.code, 0, `${r.out}\n${r.err}`)
    assert.match(r.out, /standing route in graph-routes\.json/)
    assert.equal(graph.seen.filter((s) => s.endsWith('/media_publish')).length, 2)
    assert.equal(JSON.parse(readFileSync(sb.queuePath(), 'utf8')).items[0].route, undefined, 'a standing route needs no per-item receipt')
  } finally { await graph.close(); sb.cleanup() }
})

// --- a one-off is one post ----------------------------------------------------

test('one reason cannot be stretched over a backlog: --force --count 80 with a reason publishes nothing', async () => {
  const sb = sandbox({ queue: backlog(80) }); const graph = await graphStub()
  try {
    const before = readFileSync(sb.queuePath(), 'utf8')
    const r = await run(join(sb.social, 'post-reels.mjs'), ['--event', EVENT, '--force', '--count', '80', '--graph-route', 'Nino asked for the API on this one'], { cwd: sb.root, base: graph.base })
    assert.equal(r.code, REFUSED, `${r.out}\n${r.err}`)
    assert.deepEqual(graph.seen, [])
    assert.equal(readFileSync(sb.queuePath(), 'utf8'), before, 'no receipt may be written by a refused run')
    assert.match(r.err, /A one-off route covers ONE post, and this run would publish 80/)
  } finally { await graph.close(); sb.cleanup() }
})

test('the default --count 2 with a reason is refused too: the second item was never approved', async () => {
  const sb = sandbox({ queue: backlog(2) }); const graph = await graphStub()
  try {
    const r = await run(join(sb.social, 'post-reels.mjs'), ['--event', EVENT, '--graph-route', 'Nino asked for the API on this one'], { cwd: sb.root, base: graph.base })
    assert.equal(r.code, REFUSED)
    assert.deepEqual(graph.seen, [])
    assert.match(r.err, /--id <item-id>/)
  } finally { await graph.close(); sb.cleanup() }
})

test('--count 1 with a reason does not publish whichever item is oldest: the post has to be named with --id', async () => {
  const sb = sandbox({ queue: backlog(2) }); const graph = await graphStub()
  try {
    const before = readFileSync(sb.queuePath(), 'utf8')
    const reason = 'Nino asked for the API on this one'
    const r = await run(join(sb.social, 'post-reels.mjs'), ['--event', EVENT, '--count', '1', '--graph-route', reason], { cwd: sb.root, base: graph.base })
    assert.equal(r.code, REFUSED, `${r.out}\n${r.err}`)
    assert.deepEqual(graph.seen, [])
    assert.equal(readFileSync(sb.queuePath(), 'utf8'), before)
    assert.match(r.err, /covers the post Nino NAMED\. 2 items are due/)

    // the same run with the item named goes through, and only that item is touched
    const named = await run(join(sb.social, 'post-reels.mjs'), ['--event', EVENT, '--count', '1', '--id', `${EVENT}-2`, '--graph-route', reason], { cwd: sb.root, base: graph.base })
    assert.equal(named.code, 0, `${named.out}\n${named.err}`)
    const items = JSON.parse(readFileSync(sb.queuePath(), 'utf8')).items
    assert.deepEqual(items.map((i) => i.status), ['pending', 'posted'])
    assert.equal(items[0].route, undefined)
    assert.equal(items[1].route.reason, reason)
  } finally { await graph.close(); sb.cleanup() }
})

test('a bare run cannot sweep up several receipted leftovers', async () => {
  const sb = sandbox({ queue: backlog(2, new Date()) }); const graph = await graphStub()
  try {
    const r = await run(join(sb.social, 'post-reels.mjs'), ['--event', EVENT, '--count', '2'], { cwd: sb.root, base: graph.base })
    assert.equal(r.code, REFUSED)
    assert.deepEqual(graph.seen, [])
  } finally { await graph.close(); sb.cleanup() }
})

test('a receipt goes stale: yesterday\'s yes does not publish today', async () => {
  const sb = sandbox({ queue: backlog(1, new Date(Date.now() - (RECEIPT_TTL_HOURS + 1) * 3600_000)) }); const graph = await graphStub()
  try {
    const r = await run(join(sb.social, 'post-reels.mjs'), ['--event', EVENT, '--count', '1'], { cwd: sb.root, base: graph.base })
    assert.equal(r.code, REFUSED)
    assert.deepEqual(graph.seen, [])
    assert.match(r.err, /route receipt is older than 24h/)
  } finally { await graph.close(); sb.cleanup() }
})

test('a fresh receipt lets the SAME post retry with no new reason', async () => {
  const sb = sandbox({ queue: backlog(1, new Date()) }); const graph = await graphStub()
  try {
    const r = await run(join(sb.social, 'post-reels.mjs'), ['--event', EVENT, '--count', '1'], { cwd: sb.root, base: graph.base })
    assert.equal(r.code, 0, `${r.out}\n${r.err}`)
    assert.match(r.out, /one-off receipt already on the item/)
    assert.ok(graph.seen.some((s) => s.endsWith('/media_publish')))
  } finally { await graph.close(); sb.cleanup() }
})

test('a receipt approves THAT post: a new caption, new photos or another account needs a new yes', async () => {
  const edits = {
    caption: (it) => { it.caption = 'A different caption Nino never saw.' },
    photos: (it) => { it.children = it.children.slice(0, 3) },
    collaborators: (it) => { it.collaborators = ['letspepper.open'] },
  }
  for (const [what, edit] of Object.entries(edits)) {
    const queue = backlog(1, new Date()); edit(queue.items[0]) // edited AFTER the receipt was recorded
    const sb = sandbox({ queue }); const graph = await graphStub()
    try {
      const r = await run(join(sb.social, 'post-reels.mjs'), ['--event', EVENT, '--count', '1'], { cwd: sb.root, base: graph.base })
      assert.equal(r.code, REFUSED, `${what}: ${r.out}\n${r.err}`)
      assert.deepEqual(graph.seen, [], what)
      assert.match(r.err, /has changed since its route was approved/, what)
    } finally { await graph.close(); sb.cleanup() }
  }
  // same item, untouched, but pointed at another account with --account
  const sb = sandbox({ queue: backlog(1, new Date()) }); const graph = await graphStub()
  try {
    const r = await run(join(sb.social, 'post-reels.mjs'), ['--event', EVENT, '--count', '1', '--account', 'ninophoto'], { cwd: sb.root, base: graph.base })
    assert.equal(r.code, REFUSED, `${r.out}\n${r.err}`)
    assert.deepEqual(graph.seen, [])
  } finally { await graph.close(); sb.cleanup() }
})

test('"publish this now" is not approval for the API: the reason has to name the surface', async () => {
  for (const reason of ['Nino said publish this now', 'Nino said do not use the Graph API here']) {
    const sb = sandbox(); const graph = await graphStub()
    try {
      const r = await run(join(sb.social, 'post-reels.mjs'), ['--event', EVENT, '--count', '1', '--id', ITEM_ID, '--graph-route', reason], { cwd: sb.root, base: graph.base })
      assert.equal(r.code, REFUSED, reason); assert.deepEqual(graph.seen, [], reason)
      assert.match(r.err, /have to name the Graph API/)
    } finally { await graph.close(); sb.cleanup() }
  }
})

test('a standing route cannot be pointed at another account with --account', async () => {
  const routes = { events: { [EVENT]: { reason: 'test fixture: drip approved by Nino', approved: '2026-09-21', accounts: ['flickday'] } } }
  const sb = sandbox({ routes, queue: backlog(2) }); const graph = await graphStub()
  try {
    const r = await run(join(sb.social, 'post-reels.mjs'), ['--event', EVENT, '--count', '2', '--account', 'ninophoto'], { cwd: sb.root, base: graph.base })
    assert.equal(r.code, REFUSED, `${r.out}\n${r.err}`); assert.deepEqual(graph.seen, [])
  } finally { await graph.close(); sb.cleanup() }
})

test('duplicate or missing ids stop the run before anything is selected', async () => {
  const q = backlog(2); q.items[1].id = q.items[0].id
  const sb = sandbox({ queue: q }); const graph = await graphStub()
  try {
    const r = await run(join(sb.social, 'post-reels.mjs'), ['--event', EVENT, '--count', '1', '--id', q.items[0].id, '--graph-route', REASON], { cwd: sb.root, base: graph.base })
    assert.equal(r.code, 1); assert.match(r.err, /unique, non-empty id/); assert.deepEqual(graph.seen, [])
  } finally { await graph.close(); sb.cleanup() }
})

test('a container built from an older version of the post is not reused under a new approval', async () => {
  const q = incidentQueue(); q.items[0].ig_container_id = 'old-container'; q.items[0].ig_container_digest = 'digest-of-the-old-payload'
  const sb = sandbox({ queue: q }); const graph = await graphStub()
  try {
    const r = await run(join(sb.social, 'post-reels.mjs'), ['--event', EVENT, '--count', '1', '--id', ITEM_ID, '--graph-route', REASON], { cwd: sb.root, base: graph.base })
    assert.equal(r.code, 0, `${r.out}\n${r.err}`)
    assert.ok(!graph.seen.some((s) => s.startsWith('POST') && s.includes('old-container')), `the stale container was published: ${graph.seen.join(', ')}`)
    assert.notEqual(JSON.parse(readFileSync(sb.queuePath(), 'utf8')).items[0].ig_container_id, 'old-container')
  } finally { await graph.close(); sb.cleanup() }
})

test('a stale container whose publish already landed marks the item posted and never posts it twice', async () => {
  const q = incidentQueue(); q.items[0].ig_container_id = 'already-live'; q.items[0].ig_container_digest = 'digest-of-the-old-payload'
  const sb = sandbox({ queue: q }); const graph = await graphStub()
  try {
    const r = await run(join(sb.social, 'post-reels.mjs'), ['--event', EVENT, '--count', '1', '--id', ITEM_ID, '--graph-route', REASON], { cwd: sb.root, base: graph.base })
    assert.equal(r.code, 0, `${r.out}\n${r.err}`)
    assert.deepEqual(graph.seen.filter((s) => s.startsWith('POST')), [], `something was built or published: ${graph.seen.join(', ')}`)
    assert.equal(JSON.parse(readFileSync(sb.queuePath(), 'utf8')).items[0].status, 'posted')
  } finally { await graph.close(); sb.cleanup() }
})

test('when Graph cannot say whether a saved container published, nothing is rebuilt', async () => {
  for (const id of ['graph-is-down', 'throttled', 'bad-param']) { // a 503, and a throttle that Graph reports as HTTP 400 code 4
  const q = incidentQueue(); q.items[0].ig_container_id = id; q.items[0].ig_container_digest = 'digest-of-the-old-payload'
  const sb = sandbox({ queue: q }); const graph = await graphStub()
  try {
    const result = await run(join(sb.social, 'post-reels.mjs'), ['--event', EVENT, '--count', '1', '--id', ITEM_ID, '--graph-route', REASON], { cwd: sb.root, base: graph.base })
    assert.equal(result.code, 1, 'an unresolved publish must fail for the caller as well as in the ledger')
    assert.deepEqual(graph.seen.filter((s) => s.startsWith('POST')), [], `rebuilt or published on an unknown status: ${graph.seen.join(', ')}`)
    const item = JSON.parse(readFileSync(sb.queuePath(), 'utf8')).items[0]
    assert.equal(item.status, 'error'); assert.match(item.error, /could not confirm/); assert.equal(item.ig_container_id, id)
  } finally { await graph.close(); sb.cleanup() }
  }
})

test('a container Graph says does not exist is rebuilt', async () => {
  const q = incidentQueue(); q.items[0].ig_container_id = 'no-such-container'; q.items[0].ig_container_digest = 'digest-of-the-old-payload'
  const sb = sandbox({ queue: q }); const graph = await graphStub()
  try {
    const r = await run(join(sb.social, 'post-reels.mjs'), ['--event', EVENT, '--count', '1', '--id', ITEM_ID, '--graph-route', REASON], { cwd: sb.root, base: graph.base })
    assert.equal(r.code, 0, `${r.out}\n${r.err}`)
    assert.equal(JSON.parse(readFileSync(sb.queuePath(), 'utf8')).items[0].status, 'posted')
  } finally { await graph.close(); sb.cleanup() }
})

test('run-drip.sh hands the gate\'s refusal code to its caller, before any credential is read', async () => {
  const sb = sandbox()
  try {
    cpSync(join(SOCIAL, 'run-drip.sh'), join(sb.social, 'run-drip.sh'))
    const src = readFileSync(join(sb.social, 'run-drip.sh'), 'utf8')
      .replace('REPO="/Users/nino/Workspace/dev/apps/letspepper"', `REPO="${sb.root}"`).replace('LOG="/tmp/lp-reels.log"', `LOG="${sb.root}/drip.log"`)
      .replace(/op read [^)]*\)/, 'echo SHOULD-NOT-BE-REACHED >&2; echo tok)')
    writeFileSync(join(sb.social, 'run-drip.sh'), src)
    const r = await new Promise((resolve) => { const c = spawn('/bin/zsh', [join(sb.social, 'run-drip.sh'), EVENT], { cwd: sb.root, stdio: ['ignore', 'pipe', 'pipe'] }); let e = ''; c.stderr.on('data', (d) => { e += d }); c.on('close', (code) => resolve({ code, e })) })
    assert.equal(r.code, REFUSED); assert.doesNotMatch(r.e, /SHOULD-NOT-BE-REACHED/)
    assert.match(readFileSync(join(sb.root, 'drip.log'), 'utf8'), /exit 3/)
  } finally { sb.cleanup() }
})

test('an unreadable approval list fails closed with the gate\'s exit code', async () => {
  const sb = sandbox(); writeFileSync(join(sb.social, 'graph-routes.json'), '{ not json'); const graph = await graphStub()
  try {
    const r = await run(join(sb.social, 'post-reels.mjs'), ['--event', EVENT, '--count', '1'], { cwd: sb.root, base: graph.base })
    assert.equal(r.code, REFUSED); assert.deepEqual(graph.seen, [])
  } finally { await graph.close(); sb.cleanup() }
})

test('a run that stops at the token check leaves no receipt behind', async () => {
  const sb = sandbox(); const graph = await graphStub()
  try {
    const r = await run(join(sb.social, 'post-reels.mjs'), ['--event', EVENT, '--count', '1', '--graph-route', 'Nino asked for the API on this one'], { cwd: sb.root, base: graph.base, token: null })
    assert.equal(r.code, 1, 'past the route gate, stopped by the missing token')
    assert.match(r.err, /IG_ACCESS_TOKEN/)
    assert.equal(JSON.parse(readFileSync(sb.queuePath(), 'utf8')).items[0].route, undefined, 'an aborted run must not leave an approved-looking item on the ledger')
    assert.deepEqual(graph.seen, [])
  } finally { await graph.close(); sb.cleanup() }
})

test('a bare or throwaway --graph-route is not a reason', async () => {
  for (const flag of [['--graph-route'], ['--graph-route', 'ok'], ['--graph-route', 'approved']]) {
    const sb = sandbox(); const graph = await graphStub()
    try {
      const r = await run(join(sb.social, 'post-reels.mjs'), ['--event', EVENT, '--count', '1', ...flag], { cwd: sb.root, base: graph.base })
      assert.equal(r.code, REFUSED, flag.join(' '))
      assert.deepEqual(graph.seen, [])
      assert.match(r.err, /Use instagram-default/)
    } finally { await graph.close(); sb.cleanup() }
  }
})

// --- post-now: the ad hoc entry point ---------------------------------------

test('post-now refuses before it writes the ledger, uploads, or calls Meta', async () => {
  const sb = sandbox({ queue: null }); const graph = await graphStub()
  try {
    const media = join(sb.root, 'frame.jpg'); writeFileSync(media, 'not a real jpeg')
    const r = await run(join(sb.social, 'post-now.mjs'), ['--account', 'flickday', '--file', media, '--caption', 'x', '--collab', 'nino.chavez.photo'], { cwd: sb.root, base: graph.base })
    assert.equal(r.code, REFUSED, `${r.out}\n${r.err}`)
    assert.equal(existsSync(sb.queuePath('adhoc')), false, 'the ad hoc ledger must not be written by a refused run')
    assert.deepEqual(graph.seen, [])
    assert.match(r.err, /re-run post-now\.mjs with {2}--graph-route/)
  } finally { await graph.close(); sb.cleanup() }
})

test('post-now --alt-text rides on a feed image and is refused on a Story', async () => {
  const sb = sandbox({ queue: null }); const graph = await graphStub()
  try {
    const media = join(sb.root, 'frame.jpg'); writeFileSync(media, 'not a real jpeg')
    const base = ['--account', 'flickday', '--file', media, '--caption', 'x', '--graph-route', 'Nino asked for the API on this one', '--dry-run']
    const ok = await run(join(sb.social, 'post-now.mjs'), [...base, '--alt-text', 'Players in black raise their arms at the net.'], { cwd: sb.root, base: graph.base })
    assert.equal(ok.code, 0, `${ok.out}\n${ok.err}`)
    assert.match(ok.out, /"alt_text": "Players in black raise their arms at the net\."/)
    const story = await run(join(sb.social, 'post-now.mjs'), [...base, '--story', '--alt-text', 'x y z'], { cwd: sb.root, base: graph.base })
    assert.equal(story.code, 1, `${story.out}\n${story.err}`)
    assert.match(story.err, /--alt-text applies to a feed image only/)
    assert.deepEqual(graph.seen, [])
  } finally { await graph.close(); sb.cleanup() }
})

test('post-now --dry-run with a reason shows the receipt it would record', async () => {
  const sb = sandbox({ queue: null }); const graph = await graphStub()
  try {
    const media = join(sb.root, 'frame.jpg'); writeFileSync(media, 'not a real jpeg')
    const r = await run(join(sb.social, 'post-now.mjs'), ['--account', 'flickday', '--file', media, '--caption', 'x', '--graph-route', 'Nino asked for the API on this one', '--dry-run'], { cwd: sb.root, base: graph.base })
    assert.equal(r.code, 0, `${r.out}\n${r.err}`)
    assert.match(r.out, /route: one-off, "Nino asked for the API on this one"/)
    assert.equal(existsSync(sb.queuePath('adhoc')), false)
    assert.deepEqual(graph.seen, [])
  } finally { await graph.close(); sb.cleanup() }
})

// --- the decision itself ----------------------------------------------------

test('local publisher sends Reel cover/collaborator and Story mention to Meta', async () => {
  for (const [type, extra] of [
    ['REELS', { video_url: 'https://media.invalid/reel.mp4', cover_url: 'https://media.invalid/cover.jpg', caption: 'Great teams solve problems.', collaborators: ['nick_maruyama'] }],
    ['STORIES', { image_url: 'https://media.invalid/story.jpg', user_tags: ['nick_maruyama'] }],
  ]) {
    const item = { id: '630-' + type, account: '630', media_type: type, scheduledAt: '2026-10-02T00:00:00Z', status: 'pending', ...extra }
    const sb = sandbox({ queue: { event: EVENT, items: [item] } }); const graph = await graphStub()
    try {
      const result = await run(join(sb.social, 'post-reels.mjs'), ['--event', EVENT, '--id', item.id, '--count', '1', '--graph-route', REASON], { cwd: sb.root, base: graph.base })
      assert.equal(result.code, 0, `${result.out}\n${result.err}`)
      assert.equal(JSON.parse(readFileSync(sb.queuePath())).items[0].status, 'posted')
      const params = graph.payloads.find((p) => p.path === '/17841411569230130/media')?.params
      assert.ok(params, 'the exact 630 account receives a container request')
      if (type === 'REELS') {
        assert.equal(params.cover_url, extra.cover_url)
        assert.equal(params.caption, extra.caption)
        assert.deepEqual(JSON.parse(params.collaborators), ['nick_maruyama'])
      } else {
        assert.deepEqual(JSON.parse(params.user_tags), [{ username: 'nick_maruyama' }])
        assert.equal(params.caption, undefined)
        assert.equal(params.collaborators, undefined)
      }
    } finally { await graph.close(); sb.cleanup() }
  }
})

test('post-now retains Story mentions and validates Reel-only JPEG cover before side effects', async () => {
  const sb = sandbox({ queue: null }); const graph = await graphStub()
  try {
    const video = join(sb.root, 'clip.mp4'), jpeg = join(sb.root, 'cover.jpg')
    writeFileSync(video, 'fixture video'); writeFileSync(jpeg, 'fixture jpeg')
    const base = ['--account', '630', '--graph-route', REASON, '--dry-run']
    const reel = await run(join(sb.social, 'post-now.mjs'), [...base, '--file', video, '--cover', jpeg, '--collab', 'nick_maruyama'], { cwd: sb.root, base: graph.base })
    assert.equal(reel.code, 0, reel.err)
    assert.match(reel.out, /"cover_file":/)
    const story = await run(join(sb.social, 'post-now.mjs'), [...base, '--file', jpeg, '--story', '--tag', 'nick_maruyama'], { cwd: sb.root, base: graph.base })
    assert.equal(story.code, 0, story.err)
    assert.match(story.out, /"user_tags": \[\s*"nick_maruyama"/)
    for (const flags of [['--cover', jpeg], ['--collab', 'nick_maruyama']]) {
      const bad = await run(join(sb.social, 'post-now.mjs'), [...base, '--file', jpeg, '--story', ...flags], { cwd: sb.root, base: graph.base })
      assert.equal(bad.code, 1)
    }
    assert.equal(existsSync(sb.queuePath('adhoc')), false)
    assert.deepEqual(graph.seen, [])
  } finally { await graph.close(); sb.cleanup() }
})

test('changing a Reel cover or Story mention invalidates its saved approval/container digest', () => {
  const reel = { id: 'r', account: '630', media_type: 'REELS', video_url: 'https://x/reel.mp4', cover_url: 'https://x/old.jpg' }
  assert.notEqual(digestOf(reel), digestOf({ ...reel, cover_url: 'https://x/new.jpg' }))
  const story = { id: 's', account: '630', media_type: 'STORIES', image_url: 'https://x/story.jpg', user_tags: ['nick_maruyama'] }
  assert.notEqual(digestOf(story), digestOf({ ...story, user_tags: ['other_user'] }))
  assert.notEqual(digestOf(story), digestOf({ ...story, user_tags: [] }))
})

test('a requested cover that is not hosted blocks every Graph call', async () => {
  const item = { id: 'cover-pending', account: '630', media_type: 'REELS', video_url: 'https://media.invalid/reel.mp4', cover_file: '/fixture/cover.jpg', cover_url: null, scheduledAt: '2026-10-02T00:00:00Z', status: 'pending' }
  const sb = sandbox({ queue: { event: EVENT, items: [item] } }); const graph = await graphStub()
  try {
    const r = await run(join(sb.social, 'post-reels.mjs'), ['--event', EVENT, '--id', item.id, '--graph-route', REASON], { cwd: sb.root, base: graph.base })
    assert.equal(r.code, 1)
    assert.deepEqual(graph.seen, [])
  } finally { await graph.close(); sb.cleanup() }
})

test('prepare-only validates one saved container without publishing; finishing reuses it', async () => {
  const audio = { audio_id: '123456789', audio_volume: 60, video_volume: 35 }
  const item = { id: 'prepared-reel', account: '630', media_type: 'REELS', video_url: 'https://media.invalid/reel.mp4', cover_url: 'https://media.invalid/cover.jpg', caption: 'Great teams solve problems.', collaborators: ['nick_maruyama'], scheduledAt: '2026-10-02T00:00:00Z', status: 'pending', audio_configuration: audio }
  const sb = sandbox({ queue: { event: EVENT, items: [item] } }); const graph = await graphStub()
  try {
    const args = ['--event', EVENT, '--id', item.id, '--count', '1', '--graph-route', REASON]
    const prepared = await run(join(sb.social, 'post-reels.mjs'), [...args, '--prepare-only'], { cwd: sb.root, base: graph.base })
    assert.equal(prepared.code, 0, prepared.err)
    const saved = JSON.parse(readFileSync(sb.queuePath())).items[0]
    assert.equal(saved.status, 'prepared')
    assert.ok(saved.ig_container_id)
    assert.equal(saved.ig_container_audio_configuration, JSON.stringify(audio))
    assert.deepEqual(JSON.parse(graph.payloads.find(p => p.path.endsWith('/media')).params.audio_configuration), audio)
    assert.ok(!graph.seen.some((r) => r.includes('/media_publish')))
    const finished = await run(join(sb.social, 'post-reels.mjs'), args, { cwd: sb.root, base: graph.base })
    assert.equal(finished.code, 0, finished.err)
    assert.equal(graph.seen.filter((r) => r === 'POST /17841411569230130/media').length, 1)
    assert.equal(graph.seen.filter((r) => r.includes('/media_publish')).length, 1)
  } finally { await graph.close(); sb.cleanup() }
})

test('post-now dry run retains chosen music and rejects invalid audio before queue or Graph writes', async () => {
  const sb = sandbox(); const graph = await graphStub()
  try {
    const video = join(sb.root, 'reel.mp4'); writeFileSync(video, 'test video')
    const base = ['--account', '630', '--file', video, '--graph-route', REASON, '--dry-run']
    const ok = await run(join(sb.social, 'post-now.mjs'), [...base, '--audio-id', '123456789', '--audio-volume', '60', '--video-volume', '35'], { cwd: sb.root, base: graph.base })
    assert.equal(ok.code, 0, ok.err)
    assert.match(ok.out, /"audio_id": "123456789"/)
    assert.match(ok.out, /"video_volume": 35/)
    for (const flags of [['--audio-id'], ['--audio-volume', '60'], ['--audio-id', '123', '--audio-volume', '0'], ['--story', '--audio-id', '123']]) {
      const bad = await run(join(sb.social, 'post-now.mjs'), [...base, ...flags], { cwd: sb.root, base: graph.base })
      assert.notEqual(bad.code, 0, `${flags} must fail`)
    }
    assert.equal(existsSync(sb.queuePath('adhoc')), false)
    assert.equal(graph.seen.length, 0)
  } finally { await graph.close(); sb.cleanup() }
})

test('music permission error never retries silently without the requested music', async () => {
  const item = { id: 'music-reel', account: '630', media_type: 'REELS', video_url: 'https://media.invalid/reel.mp4', caption: 'Tournament weekends are back.', scheduledAt: '2000-01-01', status: 'pending', audio_configuration: { audio_id: '123' } }
  const sb = sandbox({ queue: { event: EVENT, items: [item] } })
  let calls = 0
  const server = http.createServer((req, res) => {
    calls++; req.resume()
    res.writeHead(403, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: { code: 200, message: 'Music permission denied' } }))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  try {
    const result = await run(join(sb.social, 'post-reels.mjs'), ['--event', EVENT, '--id', item.id, '--graph-route', REASON], { cwd: sb.root, base: `http://127.0.0.1:${server.address().port}` })
    assert.notEqual(result.code, 0)
    assert.equal(calls, 1)
    assert.equal(JSON.parse(readFileSync(sb.queuePath())).items[0].status, 'error')
  } finally { await new Promise(resolve => server.close(resolve)); sb.cleanup() }
})

test('digestOf: a legacy item with no alt_text and no Facebook destination hashes exactly as the pre-alt_text/pre-Facebook formula did', () => {
  // Reconstructs digestOf()'s formula as it stood before alt_text/Facebook were added
  // (the two-element image tuple, and no trailing facebook slot at all) and asserts the
  // CURRENT function still produces the identical hash for a legacy-shaped item. If this
  // ever diverges, every live one-off receipt on an ordinary (no alt_text, IG-only) item
  // reads as "changed" the moment this ships, and post-reels.mjs rebuilds every saved
  // container on its next run for no reason.
  const legacyDigestOf = (item, account, event = '') => {
    const type = item?.media_type || 'REELS'
    const media = type === 'CAROUSEL'
      ? (item.children || []).map((c) => (c.media_type === 'VIDEO' ? ['VIDEO', c.video_url || null] : ['IMAGE', c.image_url || null]))
      : type === 'IMAGE' ? [['IMAGE', item?.image_url || null]]
      : type === 'STORIES' ? [item?.video_url ? ['VIDEO', item.video_url] : ['IMAGE', item?.image_url || null]]
      : [['VIDEO', item?.video_url || null]]
    const words = type === 'STORIES' ? [] : [item?.caption || '', item?.collaborators || [], item?.user_tags || []]
    const shown = [event, item?.id ?? null, account || item?.account || null, type, words, media]
    return createHash('sha256').update(JSON.stringify(shown)).digest('hex').slice(0, 16)
  }
  for (const item of [
    incidentQueue().items[0], // CAROUSEL, no alt_text, no channels
    { id: 'img-1', account: 'flickday', media_type: 'IMAGE', image_url: 'https://x/1.jpg', caption: 'c', collaborators: [], user_tags: [] },
    { id: 'reel-1', account: 'flickday', media_type: 'REELS', video_url: 'https://x/1.mp4', caption: 'c', collaborators: [], user_tags: [] },
    { id: 'story-1', account: 'flickday', media_type: 'STORIES', image_url: 'https://x/1.jpg' },
  ]) {
    assert.equal(digestOf(item, undefined, EVENT), legacyDigestOf(item, undefined, EVENT), item.id)
  }
})

test('digestOf: a carousel image child\'s own user_tags change the digest (they are sent on that child\'s container)', () => {
  const carousel = (children) => ({ id: 'car-1', account: 'flickday', media_type: 'CAROUSEL', caption: 'c', collaborators: [], user_tags: [], children })
  const untagged = carousel([{ image_url: 'https://x/1.jpg' }, { image_url: 'https://x/2.jpg' }])
  const tagged = carousel([{ image_url: 'https://x/1.jpg', user_tags: [{ username: 'school', x: 0.5, y: 0.5 }] }, { image_url: 'https://x/2.jpg' }])
  const retagged = carousel([{ image_url: 'https://x/1.jpg', user_tags: [{ username: 'other', x: 0.5, y: 0.5 }] }, { image_url: 'https://x/2.jpg' }])
  assert.notEqual(digestOf(untagged, undefined, EVENT), digestOf(tagged, undefined, EVENT))
  assert.notEqual(digestOf(tagged, undefined, EVENT), digestOf(retagged, undefined, EVENT))
  // An empty child tag list sends nothing, so it hashes like no tags at all.
  assert.equal(digestOf(untagged, undefined, EVENT), digestOf(carousel([{ image_url: 'https://x/1.jpg', user_tags: [] }, { image_url: 'https://x/2.jpg' }]), undefined, EVENT))
})

test('digestOf: alt_text and a Facebook destination DO change the digest (they are new content that was not approved before)', () => {
  const base = { id: 'img-1', account: 'flickday', media_type: 'IMAGE', image_url: 'https://x/1.jpg', caption: 'c', collaborators: [], user_tags: [] }
  assert.notEqual(digestOf(base, undefined, EVENT), digestOf({ ...base, alt_text: 'a photo' }, undefined, EVENT))
  assert.notEqual(digestOf(base, undefined, EVENT), digestOf({ ...base, channels: ['instagram', 'facebook'], facebook_caption: 'fb' }, undefined, EVENT))
})

test('checkRoute: the rules, without a subprocess', () => {
  const items = incidentQueue().items
  const none = { events: {} }
  assert.equal(checkRoute({ event: EVENT, items, routes: none }).ok, false)
  assert.deepEqual(checkRoute({ event: EVENT, items, routes: none }).missing.map((i) => i.id), [ITEM_ID])

  const stamped = [{ ...items[0], route: receiptFor(items[0]) }]
  assert.equal(checkRoute({ event: EVENT, items: stamped, routes: none }).kind, 'one-off')

  // without a standing route a run is one post: two items are refused even when both hold a fresh receipt
  const mixed = [stamped[0], { ...items[0], id: 'second' }]
  assert.equal(checkRoute({ event: EVENT, items: mixed, routes: none }).why, 'batch')
  assert.deepEqual(checkRoute({ event: EVENT, items: mixed, routes: none }).missing.map((i) => i.id), ['second'])
  assert.equal(checkRoute({ event: EVENT, items: [stamped[0], stamped[0]], routes: none }).why, 'batch')
  assert.equal(checkRoute({ event: EVENT, items: mixed, routes: none, reasonFlag: 'Nino asked for the API' }).ok, false)
  // one item in the batch, but picked by queue order out of several: refused until it is named
  assert.equal(checkRoute({ event: EVENT, items, routes: none, reasonFlag: 'Nino asked for the API', named: false, candidates: 2 }).why, 'unnamed')
  assert.equal(checkRoute({ event: EVENT, items, routes: none, reasonFlag: 'Nino asked for the API', named: false, candidates: 1 }).ok, true, 'a queue holding one due item names it by itself')
  assert.equal(checkRoute({ event: EVENT, items: stamped, routes: none, named: false, candidates: 3 }).why, 'unnamed', 'a fresh receipt does not excuse an unnamed pick either')
  // a reason stamps exactly the one item
  assert.deepEqual(checkRoute({ event: EVENT, items, routes: none, reasonFlag: 'Nino asked for the API' }).stamp.map((i) => i.id), [ITEM_ID])

  // freshness: a receipt is good for RECEIPT_TTL_HOURS, not before it was written, not after it lapsed
  const at = new Date('2026-09-21T18:00:00Z')
  const r = (hoursAgo) => ({ ...items[0], route: receiptFor(items[0], new Date(at.getTime() - hoursAgo * 3600_000)) })
  assert.equal(hasReceipt(r(1), at, undefined, EVENT), true)
  assert.equal(hasReceipt(r(RECEIPT_TTL_HOURS + 1), at, undefined, EVENT), false)
  assert.equal(hasReceipt(r(-1), at, undefined, EVENT), false, 'a receipt dated in the future is not a receipt')
  assert.equal(hasReceipt({ ...items[0], route: { ...receiptFor(items[0]), recorded_at: 'not a date' } }, at), false)

  // malformed receipts and entries do not count
  assert.equal(hasReceipt({ ...items[0], route: makeReceipt('Nino named the API for this post', 'test') }, new Date(), undefined, EVENT), false, 'a receipt with no digest approves nothing')
  assert.equal(hasReceipt({ ...items[0], caption: 'edited', route: receiptFor(items[0]) }, new Date(), undefined, EVENT), false, 'the digest binds the caption')
  assert.equal(hasReceipt({ ...items[0], route: receiptFor(items[0]) }, new Date(), 'ninophoto', EVENT), false, 'and the account the run will publish to')
  assert.equal(hasReceipt({ ...items[0], route: receiptFor(items[0], new Date(), 'ninophoto') }, new Date(), 'ninophoto', EVENT), true)
  assert.equal(hasReceipt({ route: { surface: 'graph', reason: '' , recorded_at: 'x' } }), false)
  assert.equal(hasReceipt({ route: { surface: 'suite', reason: 'r', recorded_at: 'x' } }), false)
  assert.equal(hasReceipt({ route: true }), false)
  assert.equal(hasStandingRoute(EVENT, { events: { [EVENT]: { reason: 'r' } } }), false, 'an entry with no approval date is not an approval')
  const entry = { reason: 'drip approved', approved: '2026-09-21', accounts: ['flickday'] }
  assert.equal(hasStandingRoute(EVENT, { events: { [EVENT]: entry } }, ['flickday']), true)
  assert.equal(hasStandingRoute(EVENT, { events: { [EVENT]: entry } }, ['ninophoto']), false, 'a standing route covers the accounts it names, nothing else')
  assert.equal(hasStandingRoute(EVENT, { events: { [EVENT]: { ...entry, approved: 'yes' } } }, ['flickday']), false, 'approved has to be a date')
  assert.equal(hasStandingRoute(EVENT, { events: { [EVENT]: { reason: 'r', approved: '2026-09-21' } } }, ['flickday']), false, 'no accounts, no route')
  assert.equal(hasStandingRoute(EVENT, { events: { [EVENT]: { ...entry, expires: '2026-09-01' } } }, ['flickday'], new Date('2026-09-21')), false, 'an expired route is over')
  assert.equal(hasStandingRoute('constructor', { events: {} }, []), false)
  // the reason has to approve THIS surface
  assert.equal(cleanReason('Nino said publish this now'), null, 'a yes to publishing is not a yes to the API')
  assert.equal(cleanReason('Nino said do not use the API for this'), null)
  assert.equal(cleanReason('Nino: post it by hand instead of the Graph API'), null)
  assert.equal(cleanReason('Nino: use the Graph API for this one'), 'Nino: use the Graph API for this one')
  for (const no of ['Nino said skip the API on this one', 'Nino said the API is wrong for this, post by hand', 'Nino said the Graph API should not be used', 'Nino mentioned the API yesterday'])
    assert.equal(cleanReason(no), null, no)
  assert.equal(hasStandingRoute(EVENT, { events: { [EVENT]: entry } }, []), false, 'an unknown account fails closed')
  assert.equal(hasStandingRoute(EVENT, { events: { [EVENT]: true } }), false)

  // the ad hoc ledger can never be given a standing route
  const adhocListed = { events: { adhoc: { reason: 'r', approved: '2026-09-21', accounts: ['flickday'] } } }
  assert.equal(hasStandingRoute('adhoc', adhocListed), false)
  assert.equal(checkRoute({ event: 'adhoc', items, routes: adhocListed }).ok, false)

  assert.equal(cleanReason(true), null)
  assert.equal(cleanReason('  ok  '), null)
  assert.equal(cleanReason(' Nino asked for the API '), 'Nino asked for the API')
})

test('the tracked route gate accepts gallery-announce for its three publishing accounts, and still refuses adhoc', () => {
  const tracked = JSON.parse(readFileSync(join(SOCIAL, 'graph-routes.json'), 'utf8'))
  assert.equal(hasStandingRoute('gallery-announce', tracked, ['letspepper']), true)
  assert.equal(hasStandingRoute('gallery-announce', tracked, ['ninophoto']), true)
  assert.equal(hasStandingRoute('gallery-announce', tracked, ['letspepper', 'ninophoto']), true)
  // Amended 2026-09-26 (Nino: "yes" to posting the Millikin album from flickday.media):
  // flickday is a publishing account too, for the Millikin album Nino moved to it.
  assert.equal(hasStandingRoute('gallery-announce', tracked, ['flickday']), true)
  assert.equal(hasStandingRoute('gallery-announce', tracked, ['someone-else']), false)
  // adhoc can never hold a standing route, tracked file or not — standingEntry() special-cases it.
  assert.equal(hasStandingRoute('adhoc', tracked, ['letspepper']), false)
  assert.equal(checkRoute({ event: 'adhoc', items: incidentQueue().items, routes: tracked }).ok, false)
})

// --- media_types: STORIES needs an explicit opt-in (2026-09-26, companion Story) ------------

test('coversMediaType: every type but STORIES is covered by an entry with no media_types field at all', () => {
  const entry = { reason: 'r', approved: '2026-09-21', accounts: ['flickday'] }
  for (const type of ['CAROUSEL', 'IMAGE', 'REELS', undefined])
    assert.equal(coversMediaType(entry, type), true, type)
  assert.equal(coversMediaType(entry, 'STORIES'), false)
  assert.equal(coversMediaType({ ...entry, media_types: ['CAROUSEL'] }, 'STORIES'), false, 'listing CAROUSEL does not imply STORIES')
  assert.equal(coversMediaType({ ...entry, media_types: ['CAROUSEL', 'STORIES'] }, 'STORIES'), true)
  assert.equal(coversMediaType(null, 'STORIES'), false, 'no entry covers nothing')
})

test('the REAL tracked gallery-announce route covers STORIES only because Nino approved it (2026-09-27), and the approval is recorded', () => {
  const tracked = JSON.parse(readFileSync(join(SOCIAL, 'graph-routes.json'), 'utf8'))
  assert.equal(hasStandingRoute('gallery-announce', tracked, ['ninophoto'], new Date(), ['CAROUSEL']), true, 'the carousel itself is unaffected')
  assert.equal(hasStandingRoute('gallery-announce', tracked, ['ninophoto'], new Date(), ['STORIES']), true,
    'the companion Story publishes through this route once media_types lists STORIES')
  // The opt-in is only legitimate with Nino's approval quoted beside it; an agent adding STORIES
  // to media_types without that would be forging the approval this file exists to record.
  assert.match(tracked.events['gallery-announce'].reason, /"approve stories"/)
})

test('checkRoute: refuses a lone STORIES item under a standing route that only covers other types, with its own "media_type" reason', () => {
  const routes = { events: { [EVENT]: { reason: 'test fixture: gallery-announce-shaped standing route', approved: '2026-09-21', accounts: ['flickday'] } } }
  const storyItem = { id: 'story-1', account: 'flickday', media_type: 'STORIES', image_url: 'https://x/1.jpg' }
  const verdict = checkRoute({ event: EVENT, items: [storyItem], routes })
  assert.equal(verdict.ok, false)
  assert.equal(verdict.why, 'media_type')
  const text = refusal({ event: EVENT, items: [storyItem], script: 'test', why: 'media_type' })
  assert.match(text, /does not cover STORIES/)
  assert.match(text, /media_types/)
  assert.match(text, /Nino has to approve Stories/)
})

test('checkRoute: the SAME entry extended with "media_types": ["CAROUSEL","STORIES"] covers the Story too', () => {
  const routes = { events: { [EVENT]: { reason: 'test fixture', approved: '2026-09-21', accounts: ['flickday'], media_types: ['CAROUSEL', 'STORIES'] } } }
  const storyItem = { id: 'story-1', account: 'flickday', media_type: 'STORIES', image_url: 'https://x/1.jpg' }
  assert.equal(checkRoute({ event: EVENT, items: [storyItem], routes }).ok, true)
})

test('standingEntry: a malformed media_types field (not an array, or non-string entries) approves nothing', () => {
  const base = { reason: 'r', approved: '2026-09-21', accounts: ['flickday'] }
  assert.ok(standingEntry(EVENT, { events: { [EVENT]: { ...base, media_types: ['CAROUSEL', 'STORIES'] } } }), 'a well-formed array is fine')
  assert.equal(standingEntry(EVENT, { events: { [EVENT]: { ...base, media_types: 'STORIES' } } }), null, 'a bare string is not an array')
  assert.equal(standingEntry(EVENT, { events: { [EVENT]: { ...base, media_types: [''] } } }), null, 'an empty string entry does not name a media type')
})

test('checkRoute: a one-off --graph-route reason is NOT gated by media_types — Nino\'s own words for THAT post cover a Story just like anything else', () => {
  const storyItem = { id: 'story-1', account: 'flickday', media_type: 'STORIES', image_url: 'https://x/1.jpg' }
  const verdict = checkRoute({ event: EVENT, items: [storyItem], routes: { events: {} }, reasonFlag: 'Nino: use the Graph API for this Story' })
  assert.equal(verdict.ok, true)
  assert.equal(verdict.kind, 'one-off')
})

test('refusal text: says what happened, where the post should go, and what counts as approval', () => {
  const items = incidentQueue().items
  const text = refusal({ event: EVENT, items, missing: items, script: 'post-reels.mjs' })
  for (const needle of ['Nothing was queued, uploaded, or sent to Meta', 'native Instagram', 'Meta Business Suite', 'meta-publish', 'graph-routes.json', 'forges an approval'])
    assert.ok(text.includes(needle), `refusal is missing: ${needle}`)
})

test('every entry in the tracked approval list is a complete approval, naming real accounts', () => {
  // A malformed entry does not approve anything, and fails silently at publish time. Catch it here.
  // hasStandingRoute(event, tracked) alone isn't the right check for an entry with real
  // accounts: entryCovers() requires accounts.length > 0 on the QUERY side, so calling it
  // with the default empty [] always returns false regardless of the entry's own validity —
  // that's what let an empty events:{} pass this test trivially before any entry existed.
  const tracked = JSON.parse(readFileSync(join(SOCIAL, 'graph-routes.json'), 'utf8'))
  const registry = JSON.parse(readFileSync(join(SOCIAL, 'accounts.json'), 'utf8')).accounts
  assert.equal(typeof tracked.events, 'object')
  for (const event of Object.keys(tracked.events)) {
    assert.notEqual(event, 'adhoc', 'the ad hoc ledger cannot hold a standing route')
    const entry = standingEntry(event, tracked)
    assert.ok(entry, `graph-routes.json: "${event}" needs a non-empty reason, an approved YYYY-MM-DD date, and a non-empty accounts[]`)
    // hasStandingRoute still proves the entry actually covers the accounts it claims to. Ask on the
    // approval date: an expired entry approves nothing now, but its shape must stay valid.
    const approvedOn = new Date(`${entry.approved}T12:00:00Z`)
    assert.ok(hasStandingRoute(event, tracked, entry.accounts, approvedOn), `graph-routes.json: "${event}"'s own accounts[] does not pass its own entryCovers() check`)
    for (const slug of entry.accounts) {
      assert.ok(registry[slug], `graph-routes.json: "${event}" names account slug "${slug}", which is not in accounts.json — a route naming an unknown slug approves nothing a run will ever match`)
    }
  }
})

// Narrow media-type enforcement is opt-in; legacy standing routes keep their contract.
test('strict media scope covers the approved Reel and refuses other types', () => {
  const entry = { reason: 'approved coaching Reel', approved: '2026-10-15', accounts: ['630'], media_types: ['REELS'], strict_media_types: true }
  assert.equal(coversMediaType(entry, 'REELS'), true)
  for (const type of ['IMAGE', 'CAROUSEL', 'STORIES', undefined])
    assert.equal(coversMediaType(entry, type), false, String(type))
  for (const type of ['IMAGE', 'CAROUSEL']) {
    const verdict = checkRoute({ event: EVENT, items: [{ id: 'other', account: '630', media_type: type }], routes: { events: { [EVENT]: entry } } })
    assert.equal(verdict.ok, false, type)
    assert.equal(verdict.why, 'media_type', type)
  }
})

test('strict media scope requires a nonempty explicit list and a boolean switch', () => {
  const base = { reason: 'r', approved: '2026-10-15', accounts: ['630'], strict_media_types: true }
  for (const entry of [base, { ...base, media_types: [] }, { ...base, media_types: ['REELS'], strict_media_types: 'true' }])
    assert.equal(standingEntry(EVENT, { events: { [EVENT]: entry } }), null)
  assert.ok(standingEntry(EVENT, { events: { [EVENT]: { ...base, media_types: ['REELS'] } } }))
})

test('legacy media lists keep their existing non-Story behavior without the strict switch', () => {
  const entry = { media_types: ['REELS'] }
  assert.equal(coversMediaType(entry, 'IMAGE'), true)
  assert.equal(coversMediaType(entry, 'CAROUSEL'), true)
  assert.equal(coversMediaType(entry, 'STORIES'), false)
})


test('an account override cannot redirect a reviewed post, even before media verification', async()=>{
  const q=incidentQueue(),sb=sandbox({queue:q}),graph=await graphStub()
  try {
    const file=join(sb.root,'selected.mp4');writeFileSync(file,'fixture')
    const item=q.items[0];item.media_type='REELS';delete item.children
    const pkg=createReviewPackage({account:item.account,mediaType:'REELS',mediaFile:file,caption:item.caption,userTags:item.user_tags,collaborators:item.collaborators,source:{reference:'fixture'}})
    pkg.state='reviewed';pkg.delivery={intent:'immediate'};pkg.digest=digestOfPackage(pkg);pkg.approval={status:'approved',evidence:'Test fixture approval only',digest:pkg.digest,approved_at:new Date(Date.now()-1000).toISOString(),expires_at:new Date(Date.now()+60000).toISOString()}
    item.video_url=graph.base+'/'+pkg.media.content_sha256+'.mp4';item.review_package=pkg;item.review_package_digest=pkg.digest;item.review_binding=makeHostedBinding(pkg,{mediaUrl:item.video_url,mediaKey:pkg.media.content_sha256+'.mp4'})
    writeFileSync(sb.queuePath(),JSON.stringify(q))
    const result=await run(join(sb.social,'post-reels.mjs'),['--event',EVENT,'--count','1','--id',ITEM_ID,'--account','letspepper','--force'],{cwd:sb.root,base:graph.base})
    assert.notEqual(result.code,0);assert.match(result.err,/queue account or media type differs/);assert.deepEqual(graph.seen,[])
  } finally {await graph.close();sb.cleanup()}
})

test('Instagram default publishes a one-off Collab through the stub with a bound receipt', async () => {
  const sb = sandbox(); const graph = await graphStub()
  try {
    const r = await run(join(sb.social, 'post-reels.mjs'), ['--event', EVENT, '--id', ITEM_ID, '--graph-route', 'instagram-default'], { cwd: sb.root, base: graph.base })
    assert.equal(r.code, 0, r.err)
    assert.equal(graph.seen.filter(path => path.endsWith('/media_publish')).length, 1)
    const [item] = JSON.parse(readFileSync(sb.queuePath(), 'utf8')).items
    assert.equal(item.status, 'posted')
    assert.match(item.route.reason, /default for Instagram/)
    assert.ok(hasReceipt(item, new Date(), undefined, EVENT))
  } finally { await graph.close(); sb.cleanup() }
})

test('Instagram default stays on one original Instagram item and cannot renew a changed or stale receipt', () => {
  const [item] = incidentQueue().items
  const check = (patch, opts = {}) => checkRoute({ event: EVENT, routes: { events: {} }, items: [{ ...item, ...patch }], reasonFlag: 'instagram-default', ...opts })
  for (const media_type of ['CAROUSEL', 'IMAGE', 'REELS', 'STORIES']) {
    assert.equal(check({ media_type, channels: ['instagram'] }).ok, true)
  }
  for (const channels of [['facebook'], ['instagram', 'facebook'], [], 'instagram']) assert.equal(check({ channels }).ok, false)
  assert.equal(check({}, { account: 'ninophoto' }).ok, false)
  assert.equal(check({}, { named: false, candidates: 2 }).ok, false)
  assert.equal(check({}, { items: [item, item] }).ok, false)
  assert.equal(check({ route: receiptFor(item), caption: 'changed' }).ok, false)
  assert.equal(check({ route: receiptFor(item, new Date(0)) }).ok, false)
})
