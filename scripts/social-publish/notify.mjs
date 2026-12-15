/**
 * Phone notifications for the gallery-announce campaign, via ntfy.sh
 * (https://ntfy.sh/<topic>, docs fetched 2026-09-26 from https://docs.ntfy.sh/publish/).
 * Nino picked "phone notification" over Slack/email on 2026-09-26.
 *
 * Shared by local scripts (build-gallery-announce.mjs, veto-announce.mjs, seed-kv.mjs) AND
 * the scheduled Worker (worker/src/index.js) — so, like hold-shape.mjs and route-shape.mjs,
 * this file has NO node: imports and can go into the Worker bundle without nodejs_compat.
 * The Worker cannot shell out to `op`, so it gets the topic AND the review key as its own
 * secret bindings (NTFY_TOPIC, REVIEW_KEY — `wrangler secret put`); local callers read them
 * from process.env or `op read` THEMSELVES — this module only ever takes them as parameters
 * and never looks either up or logs one.
 *
 * The topic is ntfy.sh's only access control (anyone who knows it can publish or subscribe),
 * which is why it lives in 1Password rather than in this file or in git history. Same now
 * true of REVIEW_KEY: it travels inside every HELD/FAILED alert body (as the Review/Cancel
 * action URLs), so the alert itself is as sensitive as the topic — see SETUP.md.
 *
 * ALERT TEXT (rewritten 2026-09-26 — supersedes an earlier "Posts <holdUntil> Chicago time,
 * two veto commands in the body" draft after Nino read the live alerts on his phone and said
 * "i'm confused on what i'm supposed to do... hard to distinguish info from action"). The
 * rule now: say what will happen with NO action required, put the one action behind a
 * button, never print a terminal command into a phone alert.
 *   HELD    "Posts <next slot>: <short name> (<N> photos)" title. An unanswered carousel
 *           says "This post is waiting for your Collab choice. Choose in Review. It will not
 *           post until you decide." Review (view) + Cancel post (http, one-tap, clears the
 *           notification) actions, tap-body → /review. No key → no actions/click; the alert
 *           still says the Collab choice blocks publication, never a fallback command.
 *   POSTED  "Posted: <short name>" + a View-on-<channel> action to the permalink, plus (IG
 *           only, when a collaborator is set) a one-line Collab-acceptance reminder — Meta
 *           gives no API to accept an invite (see SETUP.md), so this is the only nudge.
 *   FAILED  "Didn't post: <short name>" + the channel and error, high priority, Review action.
 *   VETOED  "Cancelled: <short name>" — "won't post" (+ reason). veto-announce.mjs marks
 *           LOCAL ONLY (it never touches KV); the Worker's /review/cancel reaches KV directly
 *           and does not set it. **seed-kv.mjs --veto sends no notification of its own at
 *           all** (checked 2026-09-26 — this file, and SETUP.md before this rewrite, both
 *           claimed otherwise; that was never true of the code).
 *
 * Header shapes, straight from the docs:
 *   Title    X-Title (alias Title) — plain text.
 *   Priority X-Priority (alias Priority) — one of max/urgent, high, default, low, min.
 *   Tags     X-Tags (alias Tags), comma-separated. A tag matching an emoji short code is
 *            rendered as an emoji by the ntfy app — Nino's no-emoji rule means every tag
 *            used below is a plain word chosen to NOT match a short code. Dropped entirely
 *            from HELD (2026-09-26): they render as a visible "Tags: ..." line, which is
 *            exactly the extra-things-to-read Nino's correction was about.
 *   Click    X-Click (alias Click) — a URL opened when the notification BODY is tapped.
 *   Actions  X-Actions (alias Actions) — up to 3 buttons. Docs fetched 2026-09-26 from
 *            docs.ntfy.sh/publish/#action-buttons (never guessed): one action per
 *            `; `-separated segment, its own fields comma-separated, a field containing a
 *            comma or semicolon double-quoted. Two of the three documented action types:
 *              view  positional: "view, <label>, <url>[, clear=true]"
 *              http  positional: "http, <label>, <url>[, method=<verb>][, headers.<H>=<v>]
 *                     [, body=<b>][, clear=true]" — method defaults to POST, which is all
 *                     this uses. `clear` removes the notification once the request the
 *                     button fired resolves — used on Cancel post so one tap both cancels
 *                     and dismisses the alert.
 *            buildActionsHeader() emits the EXPLICIT `key=value` form of both
 *            (`action=view, label=..., url=...`), not the positional form shown above — see
 *            that function's own comment for why (verified against ntfy's parser source that
 *            the positional form is actually safe too, for a URL whose query string carries
 *            "=" and "&", but the explicit form removes the ambiguity for good).
 *
 * "ntfy supports UTF-8 in HTTP headers, but not every library or programming language
 * does" (the docs' own words) — Node's fetch (undici) throws on a header value outside
 * Latin-1/ByteString, which an em dash or a curly quote IS outside of (an accented letter
 * like "ñ" is inside Latin-1 and would actually be fine either way). Rather than depend on
 * that boundary — or the docs' RFC 2047 escape — every header value here is transliterated
 * to plain ASCII first (asciiHeaderValue). These are short factual strings; losing an accent
 * mark costs nothing. `click` and `actions` URLs are passed through untransliterated (see
 * their own comments) — mangling a URL breaks the link outright, which is worse than the
 * header-encoding risk this guards against, and every URL this file builds is already
 * ASCII (album ids, review keys, https://).
 *
 * Never throws: a notification failure must not block or fail a publish. Every call site
 * awaits notify() and it always resolves, logging (never the topic, the review key, or the
 * full URL) on failure.
 */

const NTFY_BASE = 'https://ntfy.sh'
const DEFAULT_TIMEOUT_MS = 5000
const WORKER_ORIGIN = 'https://letspepper-reels-worker.biq.workers.dev'
// Noon and 5pm, America/Chicago. The one default behind ALLOWED_HOURS_CENTRAL, for the builder and
// the Worker alike; notify.test.mjs fails if worker/wrangler.jsonc sets anything else.
export const DEFAULT_ALLOWED_HOURS_CENTRAL = [12, 17]

/** Plain-ASCII transliteration for one header value. Pure, no network — accents are
 * dropped (NFKD decomposition + strip combining marks, so "ñ" -> "n"), en/em dashes and
 * curly quotes are normalized to their ASCII equivalents, and anything still outside
 * printable ASCII is dropped rather than risk a runtime header-encoding error. */
export function asciiHeaderValue(value = '') {
  return String(value)
    .normalize('NFKD').replace(/[̀-ͯ]/g, '')
    .replace(/[‒-―−]/g, '-')
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/[^\x20-\x7e]/g, '')
    .trim()
}

/** One ntfy Actions-header field, quoted only when it carries a comma or semicolon (the
 * two characters the short format's own separators use) — per the docs' own examples,
 * every other character (including spaces) is safe unquoted. */
function actionField(value) {
  const s = String(value)
  return /[,;]/.test(s) ? `"${s.replace(/"/g, '\\"')}"` : s
}

/** The X-Actions header value for one or more actions — see this file's header for the
 * short-format shape. Only `view` and `http` are implemented; nothing here uses ntfy's third
 * type (`broadcast`, an Android intent).
 *
 * Uses the EXPLICIT `key=value` form (`action=view, label=..., url=...`), not the positional
 * form the docs lead with (`view, ..., ...`) — deliberately, not by default. Verified against
 * ntfy's own parser (github.com/binwiederhier/ntfy `action/action.go`, fetched 2026-09-26): a
 * section is read as `key=value` only when it matches `^([-.\w]+)\s*=\s*` at its very start,
 * so a positional URL value beginning "https://..." is never misread as a key (the colon
 * breaks the match before any "=" — verified against the parser's own regex, not assumed).
 * That means the positional form IS safe for a URL whose query string carries "=" and "&"
 * (both of ours do — reviewUrlFor/reviewCancelUrlFor put key/id there). The explicit form is
 * used anyway because it removes the ambiguity for good rather than resting on one parser's
 * behavior today: a reader (or a future ntfy version) checking "does a value with '=' in it
 * break this" doesn't have to re-derive the same proof. */
export function buildActionsHeader(actions = []) {
  return actions.map((a) => {
    if (a.action === 'view') {
      const parts = [`action=view`, `label=${actionField(a.label)}`, `url=${actionField(a.url)}`]
      if (a.clear) parts.push('clear=true')
      return parts.join(', ')
    }
    if (a.action === 'http') {
      const parts = [`action=http`, `label=${actionField(a.label)}`, `url=${actionField(a.url)}`]
      if (a.method) parts.push(`method=${a.method}`)
      if (a.clear) parts.push('clear=true')
      return parts.join(', ')
    }
    throw new Error(`buildActionsHeader: unknown action type "${a.action}"`)
  }).join('; ')
}

/**
 * The exact request ntfy.sh/publish/ documents for one notification — pure, no network,
 * so it's directly testable without mocking fetch. `click` and each action's `url`, if
 * present, must already be well-formed URLs (passed through, not transliterated — mangling
 * one would break the link).
 */
export function buildNtfyRequest({ topic, title, message, priority = 'default', tags = [], click, actions = [] } = {}) {
  if (!topic) throw new Error('notify: no topic given')
  const headers = { 'content-type': 'text/plain; charset=utf-8' }
  if (title) headers['X-Title'] = asciiHeaderValue(title)
  if (priority) headers['X-Priority'] = priority
  if (Array.isArray(tags) && tags.length) headers['X-Tags'] = tags.map(asciiHeaderValue).join(',')
  if (click) headers['X-Click'] = click
  if (Array.isArray(actions) && actions.length) headers['X-Actions'] = buildActionsHeader(actions)
  return { url: `${NTFY_BASE}/${topic}`, headers, body: asciiHeaderValue(message || '') }
}

/**
 * POST one notification to ntfy.sh. Never throws — every failure (missing topic, network
 * error, timeout, non-2xx) is caught and logged without the topic or URL, and resolves
 * to { ok: false, error } rather than rejecting, so a caller can `await notify(...)`
 * unconditionally without a try/catch of its own. Resolves { ok: true } on a 2xx.
 */
export async function notify({ topic, title, message, priority, tags, click, actions, fetchImpl = fetch, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  if (!topic) { console.error('notify: skipped — no topic configured (NTFY_TOPIC unset)'); return { ok: false, error: 'no topic' } }
  let request
  try { request = buildNtfyRequest({ topic, title, message, priority, tags, click, actions }) }
  catch (e) { console.error(`notify: could not build request — ${e.message}`); return { ok: false, error: e.message } }

  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null
  try {
    const res = await fetchImpl(request.url, {
      method: 'POST', headers: request.headers, body: request.body,
      ...(controller ? { signal: controller.signal } : {}),
    })
    if (!res.ok) { console.error(`notify: ntfy.sh refused the notification (${res.status})`); return { ok: false, error: `http ${res.status}` } }
    return { ok: true }
  } catch (e) {
    console.error(`notify: failed to reach ntfy.sh — ${e.message}`) // never the topic/URL
    return { ok: false, error: e.message }
  } finally {
    if (timer) clearTimeout(timer)
  }
}

// ---------------------------------------------------------------------------
// Time formatting + scheduling — shared by the alert builders below and by
// worker/src/index.js's /review page, so the two surfaces never show two
// different ideas of "when."
// ---------------------------------------------------------------------------

/** "Sat 10:08 PM Central" — plain, no-jargon Chicago-time label. Never "CDT"/"CST" (Nino:
 * the alert should read as a time, not a timezone lesson) and never a bare ISO string.
 * Returns null for a missing/invalid input rather than "Invalid Date". */
export function chicagoLabel(iso) {
  if (!iso) return null
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return null
  const s = d.toLocaleString('en-US', { timeZone: 'America/Chicago', weekday: 'short', hour: 'numeric', minute: '2-digit' })
  return `${s.replace(',', '')} Central`
}

/** ALLOWED_HOURS_CENTRAL ("12,17") as hours of the Chicago day; the default when it names none. */
export function parseAllowedHours(raw) {
  const hours = String(raw ?? '').split(',').filter((h) => h.trim()).map(Number)
    .filter((h) => Number.isInteger(h) && h >= 0 && h <= 23)
  return hours.length ? hours : DEFAULT_ALLOWED_HOURS_CENTRAL
}

const CHICAGO_HOUR = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Chicago', hour: 'numeric', hourCycle: 'h23' })

/** Is this instant inside an allowed Chicago hour? Follows daylight saving: noon is 17:00 UTC in
 * summer and 18:00 UTC in winter. Fixed UTC hours posted at 11am and 4pm from November to March. */
export function inAllowedHour(date, hours = DEFAULT_ALLOWED_HOURS_CENTRAL) {
  return hours.includes(Number(CHICAGO_HOUR.format(date)) % 24)
}

const HOUR_MS = 3600_000

/**
 * The first allowed slot at or after `afterIso` — what the HELD alert's title calls "Posts at"
 * and what the builder writes to `scheduledAt` (Nino, 2026-09-26: the post goes out at the first
 * allowed slot at or after holdUntil). Walks forward one hour at a time and asks inAllowedHour(),
 * the same check the Worker gates on, so the two cannot disagree. Two days is enough to reach the
 * next day's slot even when the clock change removes one.
 */
export function nextAllowedSlot(afterIso, hours = DEFAULT_ALLOWED_HOURS_CENTRAL) {
  const first = Math.ceil(new Date(afterIso).getTime() / HOUR_MS) * HOUR_MS
  for (let t = first; t <= first + 48 * HOUR_MS; t += HOUR_MS) {
    if (inAllowedHour(t, hours)) return new Date(t).toISOString()
  }
  throw new Error(`no posting slot within two days of ${afterIso} for Central hours ${JSON.stringify(hours)}`)
}

/** The /review page link for one item — carried as the HELD alert's tap-body Click target,
 * its Review action, and the FAILED alert's Review action. Undefined when no key resolves,
 * so every caller fails soft (see resolveReviewKey() in build-gallery-announce.mjs and
 * REVIEW_KEY in worker/src/index.js) rather than sending a link that 403s. */
export function reviewUrlFor(reviewKey, itemId) {
  if (!reviewKey || !itemId) return undefined
  return `${WORKER_ORIGIN}/review?key=${encodeURIComponent(reviewKey)}#${encodeURIComponent(itemId)}`
}

/** The one-tap Cancel action's target — key and id ride the query string, not a form body:
 * ntfy's `http` action sends no form content-type, so worker/src/index.js's /review/cancel
 * has to (and does) accept this shape as an alternative to the review page's own HTML form
 * POST. See that handler's own comment. */
export function reviewCancelUrlFor(reviewKey, itemId) {
  if (!reviewKey || !itemId) return undefined
  return `${WORKER_ORIGIN}/review/cancel?key=${encodeURIComponent(reviewKey)}&id=${encodeURIComponent(itemId)}`
}

// ---------------------------------------------------------------------------
// Event-specific builders — pure (no network, no topic/key lookup), so each is
// directly testable and --dry-run can print exactly what WOULD be sent.
// ---------------------------------------------------------------------------

/** a. HELD — build-gallery-announce.mjs, appended (non-dry-run) only. `shortName` is the
 * event/matchup segment of the album name ("JCA at ACC"), not its full standard name —
 * gallery-announce-caption.mjs's shortAlbumName() derives it; this module never parses an
 * album name itself. Fail-soft shape: pass reviewUrl/reviewCancelUrl only when REVIEW_KEY
 * resolved — with neither, this sends the outcome alone and no action can be taken from the
 * alert (the caller already logged why; see resolveReviewKey()). Never a terminal command
 * in the body — that was the pre-2026-09-26 shape Nino read as "too much to parse."
 *
 * `pendingSchoolTeams` (added 2026-09-26, school-tags.mjs): names of any college teams whose
 * Instagram handle could NOT be confirmed (school-tags.mjs's `pending`, never `tagged`) — a
 * REAL action Nino can take during the hold, so "Nothing to do" would be false when this is
 * non-empty. Confirmed/auto-tagged accounts are deliberately NOT listed here: they need no
 * action, and Nino's 2026-09-26 correction on this exact alert ("hard to distinguish info
 * from action") is why informational detail belongs on /review, not stacked into this body.
 * A non-college or fully-confirmed album passes nothing (or an empty array) and the alert
 * reads exactly as it did before this field existed.
 *
 * `hasStory` (added 2026-09-26, companion-story.mjs): true when this album also got a
 * companion Story queued alongside its carousel. ONE alert per album, not two — a second push
 * notification for the Story would be exactly the extra-thing-to-read Nino's own correction on
 * this alert was about — so this only adds a short title suffix; the Story itself shows up
 * next to its carousel on /review (see worker/src/index.js's renderItemCard). */
export function heldNotification({ shortName, photoCount, holdUntilIso, nextSlotIso, reviewUrl, reviewCancelUrl, pendingSchoolTeams = [], hasStory = false, collabAsk = false }) {
  const plural = photoCount === 1 ? '' : 's'
  const actions = []
  if (reviewUrl) actions.push({ action: 'view', label: 'Review', url: reviewUrl })
  if (reviewCancelUrl) actions.push({ action: 'http', label: 'Cancel post', url: reviewCancelUrl, clear: true })
  const cancelLine = collabAsk
    ? (reviewUrl ? 'Choose in Review. It will not post until you decide.' : 'It will not post until the Collab choice is recorded in Review.')
    : (reviewUrl ? `Cancel before ${chicagoLabel(holdUntilIso)} if you don't want it.` : 'It posts on its own.')
  const outcomeLine = collabAsk
    ? 'This post is waiting for your Collab choice.'
    : pendingSchoolTeams.length
      ? `Tag by hand: ${pendingSchoolTeams.join(', ')}.`
      : 'Nothing to do.'
  return {
    title: `Posts ${chicagoLabel(nextSlotIso)}: ${shortName} (${photoCount} photo${plural}${hasStory ? ' + Story' : ''})`,
    message: `${outcomeLine} ${cancelLine}`,
    priority: 'default',
    click: reviewUrl || undefined,
    actions,
  }
}

/** b. POSTED — Worker, once per channel that actually published. `collaborator`: Meta gives
 * no API to accept a Collab invite (SETUP.md), so the only nudge is this line — shown on the
 * Instagram destination only, since Facebook carries no Collab at all. */
export function postedNotification({ albumName, channel, permalink, collaborator }) {
  const channelLabel = channel === 'facebook' ? 'Facebook' : 'Instagram'
  const message = channel === 'instagram' && collaborator
    ? `Accepted the Collab yet? Open Instagram as ${collaborator} and accept the invite.`
    : 'Live.'
  return {
    title: `Posted: ${albumName}`,
    message: permalink ? message : `${message}\n(No permalink available.)`,
    priority: 'default',
    tags: ['gallery-announce', 'posted', channel],
    click: permalink || undefined,
    actions: permalink ? [{ action: 'view', label: `View on ${channelLabel}`, url: permalink }] : [],
  }
}

/** c. FAILED — Worker, terminal errors only (never a transient "resumes next run" note). */
export function failedNotification({ albumName, channel, error, reviewUrl }) {
  const channelLabel = channel === 'facebook' ? 'Facebook' : 'Instagram'
  return {
    title: `Didn't post: ${albumName}`,
    message: `${channelLabel} didn't post: ${error}`,
    priority: 'high',
    tags: ['gallery-announce', 'failed', channel],
    click: reviewUrl || undefined,
    actions: reviewUrl ? [{ action: 'view', label: 'Review', url: reviewUrl }] : [],
  }
}

/** d. VETOED — veto-announce.mjs (local only, `localOnly: true`) or the Worker's own
 * /review/cancel, which reaches KV directly (`localOnly: false`). `localOnly` must be
 * honest: a confirmation that doesn't say "local only" reads as "this is stopped," and it
 * is not stopped until the same veto reaches the Worker's copy in KV. NOTE: seed-kv.mjs
 * --veto also reaches KV but does not call this — it sends no VETOED notification at all. */
export function vetoedNotification({ albumName, reason, localOnly }) {
  return {
    title: `Cancelled: ${albumName}`,
    message: [
      `Won't post.${reason ? ` ${reason}.` : ''}`,
      localOnly
        ? 'LOCAL ONLY — not yet seeded to the Worker. If seed-kv.mjs --append --put already ran for this album, it still publishes until seed-kv.mjs --veto --put also runs.'
        : null,
    ].filter(Boolean).join('\n'),
    priority: 'default',
    tags: ['gallery-announce', 'vetoed'],
  }
}
