/**
 * Publish due posts to Instagram via the Graph API — multi-account, with
 * user-tagging and Collab co-author invites. Owned pipeline, no third-party.
 *
 *   IG_ACCESS_TOKEN=$(op read "op://Developer Secrets/Meta Lets Pepper Instagram Publisher/credential") \
 *   node scripts/social-publish/post-reels.mjs --event bell-pepper-2026 --count 2
 *
 * Auth: owned accounts use the Almost Flickday System User token; partner
 * accounts may use their own Facebook User OAuth token (accounts.json token_ref).
 * This entry point expects the selected account's token in IG_ACCESS_TOKEN.
 * Page publishing has a separate credential. Host is graph.facebook.com;
 * address each Instagram account by its verified numeric ig_user_id.
 *
 * Per queue item (see build-queue.mjs):
 *   account        slug into accounts.json (e.g. "letspepper")
 *   media_type     REELS | IMAGE | CAROUSEL | STORIES
 *   video_url      REELS / STORIES video / carousel video child
 *   image_url      IMAGE / STORIES image / carousel image child
 *   children       [{media_type,image_url|video_url,user_tags?}, ...]  (CAROUSEL only)
 *   caption        post caption
 *   user_tags      ["username", ...] or [{username,x,y}, ...]   real Graph API
 *                  tags (not caption mentions), including Story mentions. On an
 *                  IMAGE (including a carousel image child), tagParams() defaults bare usernames to a
 *                  dead-center (0.5, 0.5) position — pass {username,x,y} for
 *                  a precise spot. On CAROUSELs, tags go on each image child,
 *                  never the parent; a child's tags override the item-level
 *                  fallback. REELS take bare usernames as-is.
 *   collaborators  ["username", ...]      send Collab co-author invites
 *   cover_url      public JPEG URL for a REELS cover
 *   audio_configuration  {audio_id, audio_volume?, video_volume?} REELS only;
 *                  selected Instagram catalog audio, retained across retries
 *
 * Flags: --count N (default 2) · --account slug (override) · --id <item-id>
 *        (publish only that queue item) · --force · --dry-run · --prepare-only
 *        --graph-route "<Nino's words>"  one-off approval to use this publisher
 *
 * RELEASE CONTRACT (release-contract.mjs): an item that post-now.mjs --release queued carries
 * `release`, with the hashes of the media it was reviewed from, its mentions, its delivery and
 * the review record. Before publishing it, the item is checked against that record again —
 * the scheduled run is hours after post-now checked it, and the ledger is a file anyone can
 * edit — then the hosted object it is about to hand Meta is fetched and hashed against the
 * reviewed hash (a ledger can point its URL anywhere; only the bytes at the URL say what goes
 * out), and a scheduled time more than LATE_GRACE_MS behind is refused rather than published
 * late. Exit code 4 names the field. --force does not make a release-bound scheduled item due
 * early: the delivery time was reviewed.
 *
 * ROUTE GATE (route-gate.mjs): nothing here runs — not the copy audit, not a
 * Graph call, not on --dry-run either — until the batch has an approved Graph
 * route: the event listed in graph-routes.json (a campaign), or a one-off
 * `route` receipt — and a one-off run publishes exactly ONE item, picked with
 * --id whenever more than one is due, so a reason given for one post cannot be
 * stretched over a backlog or land on a different post. Approved Instagram posts
 * use --graph-route instagram-default, including Collabs. The
 * `meta-publish` skill owns that decision. Exit code 3 on refusal.
 *
 * Flow (Graph API v25.0):
 *   POST /{ig}/media  (build container; carousel = children first) → creation_id
 *   GET  /{container}?fields=status_code   poll until FINISHED (every type —
 *        image containers race too: publishing one before it's ready throws
 *        "Media ID is not available")
 *   POST /{ig}/media_publish  creation_id  → media id
 * Queue persisted after every item so a crash never double-posts.
 *
 * --prepare-only creates and validates an unpublished container, retaining its
 * ID and payload digest. Resume with --id without this flag; do not create a new
 * post-now item. A failure exits nonzero and retains the ledger for reconciliation.
 * Meta's IG User /media reference documents collaborators, cover_url and Story
 * user_tags (rechecked 2026-10-02). Never silently drop a requested field.
 *
 * FACEBOOK PAGE (2026-11-27, facebook-page.mjs): an item queued from a reviewed release.json with
 * a Facebook destination (`channels` includes "facebook") also publishes to the account's paired
 * Page — a Reel through Meta's Reels Publishing API, an image through /{page-id}/photos — with its
 * own reviewed caption, using FB_ACCESS_TOKEN (accounts.json fb_token_ref), never the Instagram
 * token. Each destination keeps its own state (status / facebook_status), as in the Worker, and a
 * Facebook-only item never touches Instagram. --facebook-draft finishes a Facebook-only Reel as a
 * Page DRAFT instead of publishing it: a proof run, terminal for its item. --prepare-only leaves
 * the Page untouched. A Worker campaign item with a Facebook channel keeps the Worker's Page path;
 * from here it publishes Instagram only, as before.
 *
 * Flags are checked: an unknown one is refused before anything runs, because a mistyped
 * --facebook-draft would otherwise be ignored and the Reel published.
 */
import { readFileSync, existsSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as sleep } from 'node:timers/promises'
import { assertGraphRoute, digestOf } from './route-gate.mjs'
import { holdBlock, linkedItemBlock } from './hold-shape.mjs'
import { collabBlock } from './collab-shape.mjs'
import { tagParams, userTagsParams } from './tag-params.mjs'
import { carouselChildParams, carouselParentParams } from './carousel-container-params.mjs'
import { queueDir, queueCheckout } from './queue-dir.mjs'
import { openQueueFile } from './queue-store.mjs'
import { audioParams } from './reel-audio.mjs'
import { assertLocalHostedBinding, assertHostedBindingShape } from './review-package.mjs'
import { compareReview, lateProblems, hostedProblems, refusalText, REFUSED_RELEASE } from './release-contract.mjs'
import { pageToken, publishPageReel, publishPagePhoto } from './facebook-page.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const GRAPH = process.env.GRAPH_BASE || 'https://graph.facebook.com/v25.0'

const args = Object.fromEntries(
  process.argv.slice(2).reduce((a, t, i, arr) => {
    if (t.startsWith('--')) {
      const next = arr[i + 1]
      a.push([t.slice(2), next === undefined || next.startsWith('--') ? true : next])
    }
    return a
  }, [])
)
const KNOWN_FLAGS = ['event', 'count', 'account', 'id', 'force', 'dry-run', 'prepare-only', 'graph-route', 'facebook-draft']
for (const flag of Object.keys(args)) {
  if (!KNOWN_FLAGS.includes(flag)) { console.error(`Unknown flag --${flag}; nothing was run. post-reels.mjs takes: ${KNOWN_FLAGS.map((f) => `--${f}`).join(' ')}`); process.exit(1) }
}
const event = args.event
const count = Number(args.count ?? 2)
const force = !!args.force
const dryRun = !!args['dry-run']
const prepareOnly = !!args['prepare-only']
const facebookDraft = !!args['facebook-draft']
const accountOverride = typeof args.account === 'string' ? args.account : null
const idFilter = typeof args.id === 'string' ? args.id : null

const TOKEN = process.env.IG_ACCESS_TOKEN
const FB_TOKEN = process.env.FB_ACCESS_TOKEN
if (!event) { console.error('Required: --event <slug>'); process.exit(1) }
if (facebookDraft && prepareOnly) { console.error('--facebook-draft and --prepare-only are different runs: a draft saves the Page Reel; --prepare-only prepares an Instagram container. Pick one.'); process.exit(1) }

const registry = JSON.parse(readFileSync(join(HERE, 'accounts.json'), 'utf8')).accounts
const queuePath = join(queueDir(), `${event}.json`)
if (!existsSync(queuePath)) { console.error(`No queue: ${queuePath}`); process.exit(1) }
// Held across Graph calls that can take minutes, so save() merges into what other runs wrote
// meanwhile instead of overwriting it (queue-store.mjs).
const store = openQueueFile(queuePath)
const q = store.data
const save = () => store.save()

function igIdFor(item) {
  const slug = accountOverride || item.account
  const acct = registry[slug]
  if (!acct) throw new Error(`unknown account "${slug}" (not in accounts.json)`)
  if (!acct.ig_user_id) throw new Error(`accounts.json: ${slug}.ig_user_id is null — resolve it (SETUP.md)`)
  return acct.ig_user_id
}

// Every item needs its own id: --id selects by it, and a route receipt is bound to it.
const ids = q.items.map((it) => it.id)
if (ids.some((id) => typeof id !== 'string' || !id.trim()) || new Set(ids).size !== ids.length) {
  console.error(`Queue ${event}: every item needs a unique, non-empty id. Fix the queue file before publishing.`); process.exit(1)
}

const now = Date.now()
// Destinations, as the Worker reads them: no `channels` is Instagram only. The Page goes out from
// here only for a release-bound item, whose Page copy was reviewed (release-contract.mjs).
const wantsInstagram = (it) => !Array.isArray(it.channels) || it.channels.includes('instagram')
const wantsFacebook = (it) => !!it.release && Array.isArray(it.channels) && it.channels.includes('facebook')
const igPending = (it) => wantsInstagram(it) && it.status !== 'posted'
const fbPending = (it) => wantsFacebook(it) && !['posted', 'draft'].includes(it.facebook_status || 'pending')
const ready = (it) => (igPending(it) || fbPending(it)) && (!it.cover_file || !!it.cover_url) &&
  (it.media_type === 'CAROUSEL' ? Array.isArray(it.children) && it.children.length : (it.video_url || it.image_url))
// A hold or a veto blocks BOTH destinations and is never opened by --force: --force
// exists to skip a future scheduledAt, not to skip a hold window nobody has cleared
// or a post Nino killed.
//
// linkedItemBlock (2026-09-26, code review): the gallery-announce companion Story's
// dependency on its carousel (linked_item_id) applies here too, not only in the scheduled
// Worker — this file is a separate publisher over the SAME queue shape (post-reels.mjs
// --event gallery-announce --id <story-id> is a real, unblocked path otherwise), and
// companion-story.mjs's own promise ("a Story is never due before its carousel has actually
// posted") has to hold no matter which publisher runs it. This is exclusion from `due` only,
// not a terminal mark — post-reels.mjs has no per-item route-refusal state machine the way the
// Worker does (its route gate is a batch precheck, not per-item), so a blocked Story here just
// isn't due, same as a hold; it does not need reviving. --force does not override it, same as
// holdBlock above.
//
// --force skips a future scheduledAt that a builder computed — not one that came from a reviewed
// release package, where the delivery time is part of what Nino was shown (release-contract.mjs).
const forceable = (it) => force && !it.release?.delivery?.scheduled_at
const due = q.items.filter((it) => ready(it) && (!idFilter || it.id === idFilter) &&
  (forceable(it) || new Date(it.scheduledAt).getTime() <= now) && !holdBlock(it, new Date(now)) && !collabBlock(it) &&
  !linkedItemBlock(it, q.items))

if (!due.length) {
  if (idFilter) { console.error(`No due item with id "${idFilter}" (missing, already posted, or not hosted).`); process.exit(1) }
  const remaining = q.items.filter((it) => igPending(it) || fbPending(it))
  const notReady = remaining.filter((it) => !ready(it)).length
  if (!remaining.length) console.log('Queue empty — all posted.')
  else if (notReady) console.log(`Nothing due: ${notReady} item(s) not yet hosted — run upload-r2.mjs.`)
  else console.log(`Nothing due. Next: ${remaining[0].id} at ${remaining[0].scheduledAt}`)
  process.exit(0)
}

const batch = due.slice(0, count)
// Validate all requested audio before a queue write or any Graph call.
for (const item of batch) audioParams(item)
// A selected-publication package is an additional opt-in gate, not a replacement
// for the route gate. It runs on dry-runs and before any Graph work.
const effectiveReviewItem = item => accountOverride ? {...item,account:accountOverride} : item
for (const item of batch) await assertLocalHostedBinding(effectiveReviewItem(item))

// Route first. It comes before the token check on purpose: an agent that is
// refused for a missing token goes and fetches one, and only then learns the
// post should not be going through this publisher at all.
assertGraphRoute({ event, items: batch, reasonFlag: args['graph-route'], script: 'post-reels.mjs', named: !!idFilter, candidates: due.length, account: accountOverride })

// Release contract, after the route and before the token, the audit, the receipt write and the
// first Graph call — on --dry-run too. An item queued from a package still has to match its
// review record here: nothing in the queue file stops a caption from being edited between the
// queue write and a scheduled run. Then the clock, then the hosted bytes (one download, skipped
// when the cheaper checks have already refused).
for (const it of batch) {
  if (!it.release) continue
  // --account would publish a reviewed post somewhere it was not reviewed for; the account is part of the release.
  if (accountOverride && accountOverride !== it.account) {
    console.error(refusalText(it.release.path || `${event}/${it.id}`, [{ field: 'account', message: `--account ${accountOverride} would publish this release to another account than the reviewed "${it.account}"` }]))
    process.exit(REFUSED_RELEASE)
  }
  const problems = [...compareReview(it), ...lateProblems(it.release.delivery, new Date(now))]
  if (!problems.length) problems.push(...await hostedProblems(it))
  if (problems.length) { console.error(refusalText(it.release.path || `${event}/${it.id}`, problems)); process.exit(REFUSED_RELEASE) }
}

// A Page draft is a proof run: only a Facebook-only Reel, now, can be "saved, not published" with
// nothing going live anywhere. Anything else is refused before a Graph call.
if (facebookDraft) {
  for (const it of batch) {
    if (!(wantsFacebook(it) && !wantsInstagram(it) && it.media_type === 'REELS' && it.release?.delivery?.immediate === true)) {
      console.error(`--facebook-draft saves a Facebook-only Reel with an immediate delivery as a Page draft; ${it.id} is ${wantsInstagram(it) ? 'also an Instagram post' : `a ${it.media_type} with delivery ${JSON.stringify(it.release?.delivery ?? null)}`}. Nothing was run.`)
      process.exit(1)
    }
  }
}

// Both credentials before the first side effect, so one destination cannot go out while the other
// was never going to: the Instagram token for an Instagram leg, the Page credential for a Page leg.
const needInstagram = batch.some(igPending)
const needFacebook = !prepareOnly && batch.some(fbPending)
if (!dryRun && needInstagram && !TOKEN) { console.error('Set IG_ACCESS_TOKEN for the selected account (see accounts.json token_ref and SETUP.md).'); process.exit(1) }
if (!dryRun && needFacebook && !FB_TOKEN) { console.error('Set FB_ACCESS_TOKEN to the Facebook Page credential for the selected account (accounts.json fb_token_ref, SETUP.md "Facebook Page destination"). Nothing was run.'); process.exit(1) }

// Refuse to publish when the current caption queue breaks its reader contract.
// This runs before the first Graph API call and audits only JSON caption fields.
execFileSync('node', [join(HERE, '..', '..', 'tools', 'lib', 'encounter-audit.mjs'),
  `--root=${queueCheckout()}`, '--surface=social publishing queue', '--strict'],
  { stdio: 'inherit' })

// Past every pre-flight check: now the one-off receipt goes on the ledger, before
// the first Graph call. A run that stopped at the token or the audit leaves none.
if (!dryRun) save()

async function api(path, params, method = 'POST', token = TOKEN) {
  const url = new URL(`${GRAPH}/${path}`)
  const body = new URLSearchParams({ ...params, access_token: token })
  const res = method === 'GET' ? await fetch(`${url}?${body}`) : await fetch(url, { method, body })
  const json = await res.json()
  if (!res.ok || json.error) {
    // json.error.message alone is often generic ("Invalid parameter") — the
    // actionable text (e.g. "User tag positions are required for image.") is
    // in error_user_msg. Surface both so a failure is diagnosable without a
    // manual curl round-trip.
    const { message, error_user_msg: userMsg } = json.error || {}
    const err = new Error([message, userMsg].filter(Boolean).join(' — ') || JSON.stringify(json))
    err.http = res.status; err.code = json.error?.code ?? null; err.subcode = json.error?.error_subcode ?? null
    throw err
  }
  return json
}

async function waitFinished(containerId) {
  for (let i = 0; i < 60; i++) {
    const { status_code } = await api(`${containerId}`, { fields: 'status_code' }, 'GET')
    if (status_code === 'FINISHED') return
    if (status_code === 'ERROR' || status_code === 'EXPIRED') throw new Error(`container ${status_code}`)
    await sleep(5000)
  }
  throw new Error('container not ready after 5 min')
}

// media_publish reliably throws Meta's generic "unexpected error, please retry"
// on the FIRST attempt for some accounts, then succeeds on a retry. Without this
// the drip fails every post and only retries on the next hourly run (or stalls if
// the laptop slept). Retry the transient error in-run with backoff; let real
// errors (bad container, permissions) surface immediately.
async function publishWithRetry(ig, creationId, attempts = 5, beforeAttempt = async () => {}) {
  for (let i = 0; ; i++) {
    await beforeAttempt()
    try {
      return await api(`${ig}/media_publish`, { creation_id: creationId })
    } catch (e) {
      const transient = /unexpected error|please retry|temporar|try again|media id is not available/i.test(e.message)
      if (i >= attempts - 1 || !transient) throw e
      await sleep(8000 * (i + 1))
    }
  }
}

async function buildContainer(ig, it) {
  if (it.media_type === 'CAROUSEL') {
    const childIds = []
    for (const child of it.children) {
      // alt_text: Meta's IG media reference lists it as "supported on a single
      // image or image media in a carousel" — an IMAGE child only, never VIDEO.
      const { id } = await api(`${ig}/media`, carouselChildParams(it, child))
      if (child.media_type === 'VIDEO') await waitFinished(id)
      childIds.push(id)
    }
    const { id } = await api(`${ig}/media`, carouselParentParams(it, childIds))
    return id
  }
  if (it.media_type === 'IMAGE') {
    const { id } = await api(`${ig}/media`, {
      image_url: it.image_url, caption: it.caption, ...(it.alt_text ? { alt_text: it.alt_text } : {}), ...tagParams(it, { image: true }),
    })
    return id
  }
  if (it.media_type === 'STORIES') {
    // Meta's IG User /media reference supports Story user_tags since 2025-07-09.
    // A mention is required when supplied: do not silently retry without it.
    const media = it.video_url ? { video_url: it.video_url } : { image_url: it.image_url }
    const { id } = await api(`${ig}/media`, { media_type: 'STORIES', ...media, ...userTagsParams(it) })
    return id
  }
  // REELS (default)
  const { id } = await api(`${ig}/media`, {
    media_type: 'REELS', video_url: it.video_url, caption: it.caption, share_to_feed: 'true',
    ...(it.cover_url ? { cover_url: it.cover_url } : {}), ...tagParams(it),
    ...audioParams(it),
  })
  return id
}

console.log(`${dryRun ? '[dry-run] ' : ''}${prepareOnly ? 'Preparing' : 'Publishing'} ${batch.length} of ${due.length} due items...\n`)

// The Instagram leg of one item. True when it posted (or prepared, with --prepare-only).
async function publishInstagram(it, slug) {
  try {
    assertHostedBindingShape(effectiveReviewItem(it),it.review_package?.delivery.intent,new Date(),{publish:true})
    const ig = igIdFor(it)
    process.stdout.write(`→ ${it.id} (@${registry[slug].handle}) ... `)
    // Reuse a prior failed run's container — a "failed" media_publish can still
    // land on Meta's side, and rebuilding a fresh container is how the Worker's
    // 2026-06-14 duplicate happened. Same creation_id retries are idempotent.
    // ...but only a container built from THIS payload. If the item changed since the
    // container was made, reusing it would publish the old post under the new approval.
    // ALWAYS ask about a saved container first, even one built from an older payload:
    // if its publish landed, this item is already live and a rebuild would post it twice.
    const payload = digestOf(it, accountOverride, event)
    let containerId = it.ig_container_id ?? null
    if (containerId) {
      // GONE only when Graph says the object does not exist: code 100 with subcode 33 (code 100
      // alone is the general "invalid parameter"). Known limit: 100/33 also covers "this token
      // cannot see it", so after a token change to a different app, reconcile by hand with
      // GET /{ig}/media before re-running an item that holds a container. Graph
      // reports throttling (codes 4, 17, 32, 613) and token errors as HTTP 400/403 too, so the
      // HTTP status cannot decide this. A timeout, 5xx, throttle or anything else is UNKNOWN — the same weather that makes a landed publish look failed —
      // and on UNKNOWN nothing is rebuilt: a second container is how a post goes out twice.
      const status = await api(`${containerId}`, { fields: 'status_code' }, 'GET')
        .then((r) => r.status_code)
        .catch((e) => (e.code === 100 && e.subcode === 33 ? 'GONE' : 'UNKNOWN'))
      if (status === 'UNKNOWN') {
        it.status = 'error'; it.error = `could not confirm whether container ${containerId} already published — not rebuilding; run again`
        save(); console.error(`HELD: ${it.error}`)
        return false
      }
      if (status !== 'PUBLISHED' && it.ig_container_digest !== payload) containerId = null // built from another payload — rebuild
      else if (status === 'PUBLISHED') {
        it.status = 'posted'; it.posted_at = new Date().toISOString()
        it.error = 'published by a prior run — ig_media_id unknown, reconcile via GET /{ig}/media'
        save(); console.log('already published by a prior run — marked posted')
        return true
      }
      else if (status !== 'FINISHED' && status !== 'IN_PROGRESS') containerId = null // expired/errored — rebuild
    }
    if (!containerId) {
      containerId = await buildContainer(ig, it)
      it.ig_container_id = containerId; it.ig_container_digest = payload
      if (it.review_package) it.review_prepared_digest = it.review_package.digest
      const audio = audioParams(it)
      if (audio.audio_configuration) it.ig_container_audio_configuration = audio.audio_configuration
      else delete it.ig_container_audio_configuration
      save()
    }
    await waitFinished(containerId)
    if (prepareOnly) {
      it.status = 'prepared'; it.prepared_at = new Date().toISOString(); it.error = null
      save(); console.log(`prepared (container ${containerId}); not published`)
      return true
    }
    const { id: mediaId } = await publishWithRetry(ig, containerId, 5, () => assertHostedBindingShape(effectiveReviewItem(it),it.review_package?.delivery.intent,new Date(),{publish:true}))
    it.status = 'posted'; it.ig_media_id = mediaId; it.posted_at = new Date().toISOString(); it.error = null
    save()
    console.log(`posted (media ${mediaId})`)
    return true
  } catch (e) {
    it.status = 'error'; it.error = e.message; save()
    console.error(`FAILED: ${e.message}`)
    return false
  }
}

// The Page leg of one release-bound item (facebook-page.mjs). True when it posted, or saved a draft.
async function publishFacebook(it, slug) {
  const acct = registry[slug]
  process.stdout.write(`→ ${it.id} (Facebook Page ${acct?.page_id ?? '?'}) ... `)
  try {
    if (!acct?.page_id) throw new Error(`accounts.json: ${slug} has no page_id`)
    const token = await pageToken({ api, token: FB_TOKEN, pageId: acct.page_id })
    const upload = async (url, headers) => {
      const res = await fetch(url, { method: 'POST', headers })
      const json = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(json.error?.message || `Facebook Reel upload failed (HTTP ${res.status})`)
      return json
    }
    const r = it.media_type === 'REELS'
      ? await publishPageReel({ api, upload, sleep, token, pageId: acct.page_id, item: it, save, draft: facebookDraft })
      : it.media_type === 'IMAGE'
        ? await publishPagePhoto({ api, token, pageId: acct.page_id, item: it, save })
        : { ok: false, message: `this publisher sends a ${it.media_type} to the Page only as a Reel or a photo` }
    if (r.ok) console.log(r.message)
    else console.error(`${r.held ? 'HELD' : 'FAILED'}: ${r.message}`)
    return r.ok
  } catch (e) {
    // Any saved video id stays on the item: the next run reads its status before sending anything.
    it.facebook_status = 'error'; it.facebook_error = e.message; save()
    console.error(`FAILED: ${e.message}`)
    return false
  }
}

let ok = 0
for (const it of batch) {
  const slug = accountOverride || it.account
  if (dryRun) {
    const where = [igPending(it) && 'instagram', fbPending(it) && `facebook page ${registry[slug]?.page_id ?? '?'}${facebookDraft ? ' (draft)' : ''}`].filter(Boolean).join(' + ')
    console.log(`would post: ${it.id} → @${registry[slug]?.handle || slug} [${it.media_type || 'REELS'}] ${where}` +
      `${it.collaborators?.length ? ` collab:${it.collaborators.join(',')}` : ''}` +
      `${it.user_tags?.length ? ` tags:${it.user_tags.join(',')}` : ''}`)
    continue
  }
  // Each destination keeps its own state; one failing never changes the other's (the Worker's rule).
  let good = true
  if (igPending(it)) good = (await publishInstagram(it, slug)) && good
  if (fbPending(it)) {
    if (prepareOnly) console.log(`  ${it.id}: Facebook Page not touched — --prepare-only prepares the Instagram container only`)
    else good = (await publishFacebook(it, slug)) && good
  }
  if (good) ok++
}
const outstanding = q.items.filter((i) => igPending(i) || fbPending(i)).length
if (!dryRun) console.log(`\n${ok}/${batch.length} ${prepareOnly ? 'prepared' : facebookDraft ? 'saved as Page drafts' : 'posted'}. ${outstanding} not yet posted.`)

if (!dryRun && ok < batch.length) process.exitCode = 1
