# Owned Instagram + Facebook Page publishing platform

**Which surface a post goes out on is not decided here.** Posts to Nino's accounts go out by hand — native Instagram for a Collab or a sticker-bearing Story, Meta Business Suite for an ordinary Instagram + Facebook Page crosspost — unless he has approved the Graph API for that post or campaign. The `meta-publish` skill owns that routing table and the preflight manifest; load it before publishing anything. This document covers one route: the owned Graph publisher, which is for scheduled, batch, drip and queue-owned campaigns. That it can also publish a Collab carousel is a capability, not an approval — see [Route gate](#route-gate).

Fully controlled, no third-party SaaS. Multi-account scheduled publishing over Instagram's [Content Publishing API](https://developers.facebook.com/docs/instagram-platform/content-publishing), Facebook's [Pages API](https://developers.facebook.com/docs/pages-api/posts/), and the [Facebook Reels Publishing API](https://developers.facebook.com/docs/video-api/guides/reels-publishing/) (Graph API v25.0). The project browser profile is the fallback for event creation, groups, Story stickers, and other surfaces the APIs do not expose.

```
accounts.json            registry: account slug → ig_user_id (+ handle, page_id)
queue-dir.mjs            where queue/ lives: the main checkout's, even from a linked worktree
queue-store.mjs          every queue write: locked, re-read and merged, so concurrent runs keep each other's items
build-queue.mjs          folder of media → queue/<event>.json (per-account, scheduled)
build-album-carousel.mjs gallery album → R2-hosted CAROUSEL queue/<event>.json
build-gallery-announce.mjs  standing campaign: one album → held CAROUSEL, APPENDED to queue/gallery-announce.json
select-gallery-photos.mjs   swappable photo-selection strategy for build-gallery-announce.mjs
alt-text.mjs                picks Instagram/Facebook alt text: the site's alt_text, or a safe fallback
gallery-announce-caption.mjs   facts-only caption template for build-gallery-announce.mjs (a college album also states the result)
rotation-result.mjs         looks up a college album's match result on therotation.tv (college only; a miss means no result line)
school-tags.mjs             resolves + live-confirms both schools' Instagram handles for a college album, from therotation.tv's own socials map (college only; unconfirmed goes to "add by hand")
held-item-shape.mjs         recaption() and reassign(): the edits seed-kv.mjs --recaption / --reassign make to one live item still held on both channels
collab-shape.mjs            explicit Collab choice + Instagram-handle validation shared by both publishers, /review, and seed-kv.mjs
notify.mjs               phone notifications (ntfy.sh) for HELD/POSTED/FAILED/VETOED — Worker-safe, no node: imports
hold-shape.mjs           the held/vetoed check both publishers share (never opened by --force)
veto-announce.mjs        kill one gallery-announce album locally before it publishes
veto-shape.mjs           the veto() function seed-kv.mjs --veto AND the Worker's /review/cancel both call — Worker-safe
upload-r2.mjs            push media to a public R2 bucket, write URLs into the queue
post-reels.mjs           local Instagram publisher (reels / image / carousel)
route-gate.mjs           refuses any local publish that has no approved Graph route
route-shape.mjs          the standing-route check both publishers share
graph-routes.json        tracked list of campaigns approved to publish through the API
seed-kv.mjs              seeds a queue into the Worker's KV with its route copied from graph-routes.json
worker/src/index.js      scheduled Instagram + Facebook Page publisher; also serves GET /review
                         and POST /review/cancel /review/collab (see "/review" below)
```

## Architecture
- **Queues live in the main checkout.** `queue/` is gitignored, so each checkout has its own copy. It holds the ad hoc ledger (`queue/adhoc.json`), every campaign queue, and the prepared-container and route-receipt state a timed-out publish is reconciled from. Every script finds it through `queue-dir.mjs`. From a linked worktree (`.worktrees/<branch>`), that is the main checkout's `scripts/social-publish/queue/`, and the pre-publish copy audit reads it there too. A worktree whose main checkout lacks this folder is refused rather than given a ledger that disappears with it. Before this, a 630 Story published from a worktree on 2026-10-15 was recorded only in that worktree's copy.
- **Concurrent runs keep each other's items.** Because every worktree shares those files, every write goes through `queue-store.mjs`, under a lock held only for the read and write. A quick edit re-reads the file and changes it in one step. `post-reels`, `upload-r2` and `build-fb-album` hold their copy across Meta and upload calls, so they merge on save: what that run changed wins, and anything it did not touch, including an item another session appended meanwhile, is kept. A plain `writeFileSync` of a queue file would erase that item; a test fails if a script writes one directly. A lock left by a crashed run is taken over by one waiter at a time. So is any lock older than 10 minutes, since the lock covers only a read and a write and its process ID may since belong to another program. A lock whose process is still running is otherwise waited on, and after 30 seconds reported, never stolen.
- **Owned accounts:** Almost Flickday (`id 4033438730307424`) owns `nino.chavez.photo`, `letspepper.open` and `flickday.media`. **Partner accounts are separate:** `630volleyball` remains owned by 630 Volleyball and uses its own Facebook User OAuth token through `accounts.json.token_ref`. An account registry entry does not grant access.
- **Two Meta apps, two isolated System Users, separate tokens.** Meta exposes the Instagram-content and Page-management use cases separately in the current app flow. `Lets Pepper Publisher` owns the Instagram credential; the employee-level `Pepper Page Publisher` owns the Facebook Page credential. This keeps a Page-token rotation from revoking the working Instagram token. Validate granted scopes and asset tasks live before enabling a destination. Use Meta's current 60-day System User token option and refresh it before expiry.
- Host is **`graph.facebook.com`** (Business path) — each account addressed by its numeric `ig_user_id`. (`graph.instagram.com` is the single-account Instagram-Login path; not used here.)
- Facebook Login supports Instagram professional accounts (Business or Creator); Story publishing requires a Business account. Collaborators must meet Meta's eligibility requirements; API Stories cannot have coauthors. Story `user_tags` mentions are supported. Read the account's `content_publishing_limit` instead of assuming unused quota. Current source: [Meta Facebook Login setup](https://developers.facebook.com/documentation/instagram-platform/instagram-api-with-facebook-login/get-started) and [IG User Media](https://developers.facebook.com/documentation/instagram-platform/instagram-graph-api/reference/ig-user/media), read 2026-10-02.

---

## Route gate

Every local publish passes through `route-gate.mjs` before the copy audit, the R2 upload and the first Graph call. It refuses (exit code `3`) unless one of these holds:

- **Standing route.** The event is listed in `graph-routes.json` with a reason, an approval date and the `accounts` it covers (enforced, including against `--account`; optional `expires`). For a scheduled, batch or drip campaign Nino has approved to run through the API. The file is tracked, so the approval is a diff he can review. It starts empty.
- **One-off route.** The command is run with `--graph-route "<Nino's words>"`, and the words have to name the Graph API as the way this post goes out — "publish this now" is not that. The reason is recorded on the queue item as `route` — the route receipt — once the run is past its token check and copy audit, and it stays in the ledger. `post-now.mjs` always needs one, because every ad hoc post is a one-off. A one-off is **one post, and the one Nino named**: without a standing route a run publishes exactly one item, picked with `--id` whenever more than one is due. So a reason given for one post cannot be stretched over a backlog with `--force --count 80`, and `--count 1` cannot land his words on whichever item happens to be oldest. A receipt goes stale after 24 hours — approval for an ad hoc post means "now" — and it is bound to the post it approved: change the account, caption, media, tags or collaborators and the item needs a new yes.

`--dry-run` is refused the same way, so a dry run cannot pass where the live run would stop. Gated entry points: `post-reels.mjs`, `post-now.mjs`, and `--post` on `build-album-carousel.mjs` and `build-top-shots.mjs`. Not gated: `build-fb-album.mjs`, a bulk fill the Facebook composer cannot do.

## Selected-publication packages

The existing `--release` format remains supported for its local reviewed-item path. The raw-footage pilot uses the richer selected-publication format below, including draft/approval state and Worker bindings. Choose one package format per invocation; combining `--release` and `--review-package` is refused. Neither format replaces route approval.

`review-package.mjs` is an additional opt-in contract for a post that has had a
single, complete human review. It does not replace the route gate. A route says
the owned publisher may be used. A selected-publication package says which
account, media type, exact caption, tags, collaborators, audio treatment,
cover, source reference, and delivery choice were reviewed.

Create a local draft package with its selected files and source reference. The
command always creates `state: "draft"` with `delivery.intent: "review-only"`;
it cannot approve or schedule a post.

```
node scripts/social-publish/review-package.mjs --create \
  --account letspepper --media-type REELS --media /absolute/selected.mp4 \
  --caption-file /absolute/caption.txt --source "TPS review frame 2026-10-18" \
  --source-file /absolute/selected-original.mp4 \
  --out /absolute/selected-publication.json
```

After the complete local review, record Nino's actual approval message or receipt,
the selected digest, canonical UTC `approved_at` and `expires_at`, and the approved
delivery choice. This CLI never invents that evidence or promotes a draft. Changing
reviewed content or delivery creates a new digest; show the changed package before
using it. A scheduled package needs exact UTC `scheduled_at`, IANA `timezone`, and
`missed_after`. Review-only, unapproved, expired, not-yet-due, late, or mismatched
packages cannot execute. This is an operator contract, not cryptographic identity
verification of the approval author.

For an approved immediate package, pass `--review-package <path>` to
`post-now.mjs` with the same account, files, exact caption, alt text, tags,
collaborators, audio, and cover. It checks local files before queue or upload
writes. `upload-r2.mjs` snapshots the selected bytes and uploads them under their
SHA256, retaining the hosted binding. Both local and Worker publishers fetch
and stream-hash the hosted media and cover before a fresh publish or retry. Only the item selected for this tick is fetched; verification requests count against its request budget. Network/host failures defer without Graph work while the approved window stays open. A confirmed hash mismatch is terminal. The delivery and approval windows are checked again before publication attempts, including after transcoding.

For an approved scheduled package, retain `review_package` and its binding on
the item before `seed-kv.mjs`. Seeding checks active items; posted/cancelled/vetoed/
skipped history is preserved without needing renewed approval. Ordinary hold and
veto controls still cancel or stop a post. Replacement content needs a new
approved package. A saved container with another package digest is refused for
manual reconciliation, rather than discarded or silently republished.

For an audio-only request, use `--change-scope audio-only` and `--source-file`
pointing to the exact selected original. FFmpeg/ffprobe are required locally: the
check compares actual compressed picture streams and presentation metadata, not
self-reported hashes. `--review-media` can bind a local music preview to the same
picture as the silent upload. `--audio-id` records native catalog music;
`--audio-representation embedded` records already-mixed audio. Never attach both.

This first version supports reviewed single images, Reels and Stories for
Instagram. Reviewed carousels and Facebook crossposts are refused in this
format (`--review-package`); they need per-child or destination-specific review
fields before extension. A Facebook Page destination goes through a
`release.json` instead: see [Facebook Page destination](#facebook-page-destination-releasejson)
under the release contract. Legacy items
without review markers keep their existing behavior and object keys. Removing
the package while leaving review markers does not downgrade it to legacy.

**The scheduled Worker** checks the same entry shape (`route-shape.mjs` owns it for both). It publishes an item only when that item's KV queue carries `meta.route`, a complete entry that is still in date and names the item's account. Anything else goes terminal before any Graph call, in the resume path as well as the fresh-post path. Terminal means both destinations are marked `error`, and `route_error` says why. `/status` reports each event's `route` and a `route_refused` count. Seed with `seed-kv.mjs`, which copies `meta.route` from the event's `graph-routes.json` entry and refuses when there isn't one:

```bash
node scripts/social-publish/seed-kv.mjs --event <slug>                     # preview: writes queue/<slug>.kv.json only
node scripts/social-publish/seed-kv.mjs --event <slug> --put               # stamps the route onto the live queue
node scripts/social-publish/seed-kv.mjs --event <slug> --replace --put     # pushes changed local content
node scripts/social-publish/seed-kv.mjs --event <slug> --revive a,b --put  # re-opens route-refused items
```

KV, not `queue/<slug>.json`, is the record of what the Worker has published, so the script reads the live key first. When it exists, the route is stamped onto the live queue and its items are left alone. `--replace` pushes the local file instead, and is refused if that would drop any publish state the Worker recorded: with a route on it, a queue that forgot an item was posted would post it again. KV has no compare-and-set, so `--put` refuses within five minutes of the hourly tick and re-reads the key just before writing; that narrows the race with a Worker run to milliseconds without closing it. A refused item stays refused when a route is added later. `--revive` puts the destinations a route refusal closed back to `pending`; a Graph error stays terminal.

**What this does not prove.** A queue written to KV is no longer, by itself, an instruction to publish. But `meta.route` is still written by whoever writes KV, so a hand-written block passes the Worker exactly as a copied one does. The tracked `graph-routes.json` entry is the approval, and the KV copy only carries it. Making the Worker refuse anything that file lacks would mean bundling the file into the Worker, so every approval would need a deploy. Not done.

Why it exists: on 2026-09-21 an agent asked to publish an ad hoc Collab carousel found this publisher, confirmed it supported the job, and published. Nino's correction — the post should have gone out by hand — arrived 26 seconds after it went live. The instructions that would have stopped it were written down and were not read. The gate does not depend on anything being read.

```bash
pnpm test:social          # every file in test/, including a replay of that incident: exit 3, zero Graph requests
pnpm social:worker:test   # every file in worker/test/: every Worker refusal sees zero Graph requests, beside a control that sees the publish
# (exact counts drift as tests are added — both scripts glob their whole test/ directory, not a fixed file, so don't hardcode a number here)
```

---

New routes limited to explicit media types can set `strict_media_types: true` beside a nonempty `media_types` array. Both the local gate and scheduled Worker then refuse every type outside that list. `seed-kv.mjs` carries the switch into production. Existing routes without the switch retain their historical non-Story behavior; Stories still require explicit opt-in.

## Release contract

The route gate says whether this publisher may be used. The release contract (`release-contract.mjs`) says whether what it is about to send is what Nino was shown. It binds content, not routing: a one-off post still needs its `--graph-route`.

Why it exists: on 2026-10-18 the TPS day-one Reel went out with four release mistakes in one post. It was rendered from a 41.3 s derivative instead of the selected 53.87 s export (the instruction had been audio-only), it carried an older caption file instead of the selected one, the @nick_maruyama and @chellechavez_ tags were missing, and it published at once when Sunday 7am CT was wanted. Every check that ran passed, because each compared a file against itself or against whichever file it had been handed. The route digest names media by hosted URL, which does not exist at review time, and it never hashed the delivery time; `post-now.mjs` defaulted `scheduledAt` to now without saying so.

**One frozen package per post.** Write `release.json` beside the media. Every array is required, so an empty list is a decision and a missing one is refused; an unknown key is refused rather than dropped; the caption is the text itself, never a path to a caption file.

```json
{
  "account": "630",
  "media_type": "REELS",
  "source": { "file": "tps-day-one.mp4" },
  "caption": "Day one is in the books. Three teams went undefeated. @nick_maruyama @chellechavez_",
  "mentions": ["nick_maruyama", "chellechavez_"],
  "user_tags": ["nick_maruyama", "chellechavez_"],
  "collaborators": [],
  "audio_configuration": null,
  "cover": null,
  "delivery": { "scheduled_at": "2026-10-19T07:00", "timezone": "America/Chicago" },
  "notes": "Selected export is the 53.87 s CapCut render, not the 41.3 s derivative."
}
```

| Field | Meaning |
|---|---|
| `account` | Destination, an `accounts.json` slug. |
| `media_type` | `REELS`, `IMAGE` or `STORIES`; checked against the file's extension. |
| `source.file` | The media, absolute or relative to the package. `review` adds `sha256` (the file bytes) and `video_md5` (the md5 of the video stream alone, via `ffmpeg -map 0:v -c copy -f md5`; `null` for an image), so an audio-only remux can be told from a re-render. |
| `caption` | Inline text. A Story's caption is `""`. |
| `mentions` | Handles (no `@`) the caption must contain as `@handle`; `review` refuses a caption that lacks one. A Story has none: its mentions are `user_tags`. |
| `user_tags` | People tags, as the publisher already takes them (bare handles, or `{username,x,y}`). |
| `collaborators` | Collab co-author invites. Never on a Story. |
| `audio_configuration` | `{"audio_id": "<numeric>", "audio_volume"?, "video_volume"?}` (see "Instagram catalog music") or `null`. Reels only. |
| `cover` | Reels only: `{"file": "cover.jpg"}` (`review` adds `sha256`) or `null`. |
| `alt_text` | Feed image only, optional. |
| `delivery` | `{"immediate": true}`, or `{"scheduled_at": "YYYY-MM-DDTHH:mm", "timezone": "<IANA zone>"}` with the time as local wall time and no offset. A time already past is refused at review, and at publish once it is more than 15 minutes behind. |
| `destinations` | Optional. `["instagram"]` when absent, as every package was before 2026-11-27; `["instagram", "facebook"]` or `["facebook"]` add the paired Facebook Page. See [Facebook Page destination](#facebook-page-destination-releasejson). |
| `facebook` | Required with a Facebook destination, refused without one: `{"caption": "<the Page caption>"}`, plus optional `title` (Reels) and `alt_text` (images). |
| `notes` | Free text for the reviewer. Not checked. |
| `review` | Written by `review`, below. Not by hand. |

**Review, then publish from the file.**

```bash
# 1. measure the media, check the mentions, record the review in the file, print what will go out
node scripts/social-publish/release-contract.mjs review /path/to/release.json

# 2. (any time) what post-now would decide, without touching anything — exit 4 names the field
node scripts/social-publish/release-contract.mjs check /path/to/release.json

# 3. publish from the package and nothing else
node scripts/social-publish/post-now.mjs --release /path/to/release.json --graph-route "<Nino's words>"
```

`review` fills `source.sha256`, `source.video_md5` and `cover.sha256`, then writes `review`: a digest of the whole item, a digest per field, and `reviewed_at`. The digest is `route-gate.mjs`'s `digestOf()` over the item with its id and hosted URLs blanked — the same formula a route receipt and a saved container are bound by — and `digestOf()` hashes the release block (media hashes, cover hash, mentions, delivery) only when an item carries one, so every receipt and container made before this existed still hashes as it did. What `review` prints is what Nino is shown; a yes is a yes to that.

`post-now.mjs --release` builds the queue item from the file alone. `--account`, `--file`, `--caption`, `--tag`, `--collab`, `--cover`, `--story`, `--alt-text` and the audio flags are refused beside it: the post cannot be the file plus whatever was typed next to it. It hashes the media again, rebuilds the item, and compares both against the review record after the route gate and before the queue write, on `--dry-run` too. Any difference exits `4` and names the field — `source.sha256` (with whether the video stream moved), `caption`, `mentions`, `user_tags`, `collaborators`, `audio_configuration`, `cover.sha256`, `account`, `delivery`. Nothing is queued, uploaded or published. The fix is never to edit around it: fix the media or the package, run `review` again, publish from the reviewed file.

Delivery comes from the file; there is no silent "now". `{"immediate": true}` publishes as before. A scheduled delivery is queued with that `scheduledAt`, hosted on R2, and left for `post-reels.mjs --event adhoc --id <id>` to publish when due (the command is printed; the drip runner can also carry it). `--force` does not pull a release-bound item forward, and `--prepare-only` is refused ahead of a scheduled time because the container would expire first. A scheduled time never quietly becomes "now" either: `review` refuses a time already past, and both publishers refuse a release-bound item once its time is more than 15 minutes behind (`LATE_GRACE_MS`) — a run at 7:05 for 7:00 is on time, a run at 10:12 is a new decision, so review it again with a new time.

The queue item carries `release` — the hashes, mentions, delivery and review record — and `post-reels.mjs` checks it against that record again before every publish, because a scheduled run is hours later and the ledger is a file. Then it fetches the hosted object it is about to hand Meta (`video_url` / `image_url`, and `cover_url`) and hashes it against the reviewed hash: a ledger can point its URL anywhere and still agree with itself, so only the bytes at the URL say what goes out. That costs one download per publish; a URL that cannot be fetched is a refusal, not a pass. The route receipt it writes is bound to the release block too.

Tests: `test/release-contract.test.mjs`. Each refusal was first run against the gate as it stood before it existed and failed there (the digest could not see media bytes or delivery; the publisher sent a mismatched item to the Graph stub; a late schedule published at once; a repointed ledger URL published other bytes); the runs are recorded on the PR that added them. The video-stream cases need `ffmpeg` and skip without it.

### Facebook Page destination (release.json)

A package can also publish to the Facebook Page its account pairs with (`accounts.json` `page_id`). Why it exists: on 2026-11-27 the Atlanta Reckoning off-the-court Reel went to Instagram from its package and its Page half was held. The contract had no way to say "and the Page, with this copy", and the 630 credential had no Page permission.

A Facebook-only package, for a Reel whose Instagram half is already live:

```json
{
  "account": "630",
  "media_type": "REELS",
  "source": { "file": "/Users/nino/Workspace/create/export/1125.mp4" },
  "caption": "", "mentions": [], "user_tags": [], "collaborators": [],
  "audio_configuration": null, "cover": null,
  "destinations": ["facebook"],
  "facebook": { "caption": "<the Page caption>", "title": null },
  "delivery": { "immediate": true }
}
```

- **Instagram-only packages are unchanged.** `destinations` and `facebook` are recorded only when the Page is a destination. An Instagram-only package reviews to the same twelve-field record and digest as before, so every existing record, receipt and saved container still matches. Dropping the Page from a reviewed crosspost, or adding it to a reviewed Instagram-only item, is refused as `destinations`.
- **The Page caption is its own.** `facebook.caption` is required (`""` for none) and is never borrowed from the Instagram caption. For 630, the Page copy keeps the body without an Instagram handle line.
- **Facebook only** is for a post whose Instagram half already went out. Its Instagram fields must be empty (`caption: ""`, the arrays `[]`, `cover: null`, no `alt_text`), because none of them would be sent, and Nino approves only what goes out.
- **What does not cross.** The Page gets the media and its own caption. Instagram `user_tags`, `mentions`, `collaborators`, the cover and alt text stay on Instagram; `review` lists them under `not on facebook`. Instagram catalog music cannot cross and is refused. No Page Stories or carousels through this route.
- **Reels spec at review.** A Page Reel must be 3 to 90 s, 9:16, at least 540×960 and 24 to 60 fps ([Reels Publishing API](https://developers.facebook.com/docs/video-api/guides/reels-publishing/), read 2026-11-27). `review` measures the file with ffprobe and refuses outside that. The Reels API takes no cover parameter, so Meta picks the frame; `review` says so.
- **Credential.** The Page leg uses `FB_ACCESS_TOKEN`, else the account's `fb_token_ref`, never the Instagram token. `review` refuses a Facebook destination for an account with no `fb_token_ref`. `post-now.mjs` reads both credentials before the queue write, so one half cannot go out while the other was never going to. The stored credential is exchanged for a Page token with `GET /{page-id}?fields=access_token` when Graph offers one, and used as it is otherwise. For 630 the ref is `Meta 630 Page Publisher`; its renewal is in the 630 repo's `docs/internal/ops/META-PUBLISHING.md`.
- **Publish.** `post-now.mjs --release` and `post-reels.mjs` publish Instagram first, then the Page. Each keeps its own state (`status` and `facebook_status`, as in the Worker), and one failing does not change the other. A Facebook-only item's `status` reads `not_requested`.
  - A Reel: `POST /{page-id}/video_reels` with `upload_phase=start`; `POST` the returned `upload_url` with `file_url` set to the hosted, hash-checked R2 copy; `upload_phase=finish` with `video_state=PUBLISHED` and `description` set to the Page caption; then poll `GET /{video-id}?fields=status` until `publish_status` is `published`.
  - An image: `POST /{page-id}/photos` with `url`, `message`, `published=true` and `alt_text_custom`.
  - The ledger records `facebook_post_id` and `facebook_permalink`. Meta allows 30 API Reels per Page per rolling 24 hours.
- **No double posts.** The video id is saved right after `start`. Every later run reads that video's status first: published means posted; otherwise the same video is uploaded or finished, never a second one; a status that cannot be read holds the item. A photo has no such object, so a photo publish whose answer was lost is held until someone checks the Page. If it is not there, publish again from the package, which makes a new item.
- **Draft proof.** `--facebook-draft` finishes a Facebook-only Reel with an immediate delivery as a Page draft (`video_state=DRAFT`) instead of publishing it, and marks the item `facebook_status: "draft"`. That is terminal: Meta documents no API step to publish a draft, so the real post is a new run from the package, and the draft is deleted or published in Business Suite. Refused on a crosspost, a scheduled delivery or an image. `--prepare-only` leaves the Page untouched.
- **Flags are checked.** `post-now.mjs` and `post-reels.mjs` refuse an unknown flag before anything runs, so a mistyped `--facebook-draft` cannot fall through to a live publish. `post-reels.mjs --account` cannot send a release-bound item to another account than the reviewed one (exit `4`).
- **Not the Worker.** A Worker campaign item with a Facebook channel keeps the Worker's Page path (`worker/src/index.js`, `publishFacebookItem`). From `post-reels.mjs` such an item publishes Instagram only, as before. `facebook-page.mjs` mirrors the Worker's Reel steps rather than sharing them, so check a change to one against the other.

Tests: `test/facebook-release.test.mjs`. The tests marked PLANTED were run against the publisher before this change (`e0e311e`) and failed there, including a mistyped `--facebok-draft` that was ignored and published. The run is recorded on the PR that added them. The Reel cases need `ffmpeg` and `ffprobe` and skip without them.

## One-time setup

### Phase 0 — account foundation (Business Manager UI; do these yourself)
The Business settings SPA resists automation and these claim assets, so they're manual. In **business.facebook.com → Almost Flickday → Business settings → Accounts → Instagram accounts**:
1. **Add** each IG account: `nino.chavez.photo`, `letspepper.open`, `flickday.media` (log into each IG when prompted). If an account shows only under a Page, use the Page's "Connect Instagram".
2. Confirm each is a **Business** account (Settings → Account type in the IG app). Creator won't publish via API.
3. Under **Accounts → Pages**, confirm each IG is linked to its FB Page (needed to resolve `ig_user_id`).

### Phase 1 — Meta apps + System User tokens (token generation is login-gated)

Meta's current app-creation flow treats **Manage messaging & content on
Instagram** and **Manage everything on your Page** as incompatible use cases.
Use two apps and two System Users attached to the same **Almost Flickday**
portfolio:

1. **Lets Pepper Publisher app + Lets Pepper Publisher System User** —
   Instagram use case. The app currently locks its token to
   `catalog_management`, `instagram_basic`, `instagram_content_publish`,
   `instagram_manage_comments`, `instagram_manage_contents`,
   `instagram_manage_insights`, `instagram_manage_messages`,
   `pages_read_engagement`, and `pages_show_list`, plus `public_profile`.
   Keep the existing owned-asset assignments.
2. **Lets Pepper Page Publisher app + Pepper Page Publisher System User** —
   Page-management use case. Assign the app with **Manage app**. Assign the
   three paired Pages with only **Content** and **Insights**, which yield
   `CREATE_CONTENT` and `ANALYZE` Page tasks.
3. Generate the Page token with only `pages_manage_posts`,
   `pages_show_list`, and `pages_read_engagement`.
4. Store each token separately in 1Password. Both expired on 2026-09-24 and
   were reissued on 2026-09-25 as non-expiring System User tokens (Meta's
   `debug_token` reports `expires_at: 0`). A non-expiring token only stops
   working when it is revoked, the System User loses an asset, or a scope is
   removed, so check it with `debug_token` rather than a calendar date. After
   reissuing one, confirm it reaches every account: the Instagram token reads
   each `ig_user_id` in accounts.json, the Page token each `page_id`.

The current Instagram credential is in `Developer Secrets` as
`Meta Lets Pepper Instagram Publisher`; the revoked `Meta Almost-Flickday` item
is retained only as an audit record. Store the active token on the Worker as
`IG_ACCESS_TOKEN`:

```bash
op item create --category "API Credential" --vault "Developer Secrets" \
  --title "Meta Lets Pepper Instagram Publisher" credential="SYSTEM_USER_TOKEN"
pnpm dlx wrangler secret put IG_ACCESS_TOKEN
```

Store the Page-publisher token in a separate item, then set it on the Worker as
`FB_ACCESS_TOKEN`:

```bash
op item create --category "API Credential" --vault "Developer Secrets" \
  --title "Meta Lets Pepper Page Publisher" credential="SYSTEM_USER_TOKEN"
pnpm dlx wrangler secret put FB_ACCESS_TOKEN
```

### Resolve IG user IDs → accounts.json
With the token, get each account's numeric id and write it into `accounts.json`:
```
TOKEN=$(op read "op://Developer Secrets/Meta Lets Pepper Instagram Publisher/credential")
# list Pages you manage and their linked IG business accounts:
curl -s "https://graph.facebook.com/v25.0/me/accounts?fields=name,id,instagram_business_account{id,username}&access_token=$TOKEN" | jq
```
Paste each `instagram_business_account.id` into the matching `ig_user_id` in `accounts.json` (and `page_id`).

### 630 partner Instagram account

The scheduled Worker uses `IG_630_ACCESS_TOKEN` for account `630`, from `op://Developer Secrets/Meta 630 Publisher/credential`. It fails before any Graph request when that binding is absent. Owned accounts continue using `IG_ACCESS_TOKEN`. That Instagram grant has no Facebook publishing permission, and the Worker has no 630 Page binding, so 630 Worker queue items stay `channels: ["instagram"]`. A 630 Page post goes through a reviewed `release.json` with a Facebook destination and the separate `Meta 630 Page Publisher` credential (`accounts.json` `fb_token_ref`), a Page token from Nino's sign-in to the `Lets Pepper Page Publisher` app: see [Facebook Page destination](#facebook-page-destination-releasejson). The 630 repo's `docs/internal/ops/META-PUBLISHING.md` owns that credential's renewal and the route. Engagement sweeps exclude this partner account.

Reels with `cover_file` must have `cover_url` before scheduling. The Worker sends that exact URL; without a custom cover it honors an explicit `thumb_offset` before its legacy random-frame fallback. `DEPLOY.md` owns deployment and verification. The 630 publishing procedure owns its default API route and content approval.

### Facebook Page destination state

Facebook publishing is opt-in per queue item:

```json
{
  "channels": ["instagram", "facebook"],
  "status": "pending",
  "facebook_status": "pending",
  "facebook_caption": "Optional Page-specific copy",
  "facebook_title": "Optional Reel title"
}
```

Legacy queue items without `channels` remain Instagram-only. Instagram continues to
use `status`, `ig_container_id`, and `ig_media_id`; Facebook uses its own
`facebook_status`, `facebook_post_id`, and `facebook_error`. A failure on one
destination never changes the other destination's receipt.

For Facebook Reels, the worker translates matching Instagram collaborator handles
into the Page IDs in `accounts.json` and sends Page collaborator invitations after
the Reel publishes. Photos publish independently to the Page that pairs with the
item's `account`.

The dedicated `FB_ACCESS_TOKEN` is used by default. If Meta requires an
asset-specific Page access token, set the matching Worker secret:

```text
FB_LETSPEPPER_ACCESS_TOKEN
FB_FLICKDAY_ACCESS_TOKEN
FB_NINOPHOTO_ACCESS_TOKEN
```

---

## Per-event run

```bash
EVENT=bell-pepper-2026
DIR="/Users/nino/Workspace/create/export/videos/Bell Pepper 2026"

# 0. a campaign needs a standing route before it can publish from this machine:
#    add "$EVENT" to scripts/social-publish/graph-routes.json with Nino's approval
#    ({ "reason", "approved": "YYYY-MM-DD", "scope" }) and commit it.

# 1. build the queue for the letspepper account — 2/day at noon & 7pm
node scripts/social-publish/build-queue.mjs \
  --dir "$DIR" --event $EVENT --account letspepper \
  --start 2026-06-16T12:00 --per-day 2 --hours 12,19

# 2. (optional) per-clip captions: "$DIR/captions.json" = { "<file>.mp4": "caption" }; re-run build-queue.
#    (optional) cross-post to Flickday's grid: add "flickday.media" to each item's
#    "collaborators" in queue/<event>.json — it appears on both grids via Collab.

# 3. upload media to R2
node scripts/social-publish/upload-r2.mjs \
  --event $EVENT --bucket letspepper-reels --prefix $EVENT \
  --public-base https://pub-xxxx.r2.dev

# 4. dry-run, then publish what's due
export IG_ACCESS_TOKEN=$(op read "op://Developer Secrets/Meta Lets Pepper Instagram Publisher/credential")
node scripts/social-publish/post-reels.mjs --event $EVENT --dry-run
node scripts/social-publish/post-reels.mjs --event $EVENT --count 2
```

Campaigns are scheduled through the Worker (`worker/wrangler.jsonc` carries the hourly cron; whether the deployed copy is armed is a Cloudflare fact, so check there). The Worker publishes a campaign only once `seed-kv.mjs` has seeded it with its route, so a campaign needs its `graph-routes.json` entry either way. No cron or launchd job on this machine publishes (checked 2026-09-21). A local cron would look like this, and needs the event's standing route in `graph-routes.json` or every run is refused:
```
5 12 * * *  cd /Users/nino/Workspace/dev/apps/letspepper && \
  IG_ACCESS_TOKEN=$(op read "op://Developer Secrets/Meta Lets Pepper Instagram Publisher/credential") \
  node scripts/social-publish/post-reels.mjs --event bell-pepper-2026 --count 5 >> /tmp/lp-reels.log 2>&1
```

## Per-album carousel (photography gallery)

One command turns a gallery album into an R2-hosted CAROUSEL queue of up to 20 photos, then
the same `post-reels.mjs` publishes it. Reads the album from the public gallery API
(no DB creds). Defaults: account `flickday`, collab `nino.chavez.photo`, bucket
`flickday-social`.

```bash
# 1. build (selects up to 20 using quality, player variety and action/
#    emotion heuristic; pass --keys DSC1,DSC2,... to curate). Writes a contact
#    sheet to .temp/<event>-carousel.jpg to eyeball first.
node scripts/social-publish/build-album-carousel.mjs \
  --album saturday-triples-the-raiders-open-rdrsVB --count 20

# 2. publish (or add --post to step 1 to chain it). An album carousel is a single
#    post, so it needs a one-off route: pass what Nino said. Without it, this is
#    refused — an ad hoc Collab goes out through native Instagram by default.
IG_ACCESS_TOKEN=$(op read "op://Developer Secrets/Meta Lets Pepper Instagram Publisher/credential") \
  node scripts/social-publish/post-reels.mjs --event rdrsVB --account flickday --count 1 \
  --graph-route "<Nino's words>"
```

Why R2 and not the gallery's `imagedelivery.net` URLs: Cloudflare Images negotiates
to webp on a webp-Accept fetch and Instagram rejects webp. The builder fetches the
`large` variant as jpeg and re-hosts on R2 (which serves the stored type verbatim).
The `flickday-social` bucket has public dev access enabled for exactly this.

## Gallery announcements (standing campaign)

The one route in graph-routes.json that isn't per-post: Nino approved a **standing**
"gallery announcements" route (2026-09-25 — quoted in that entry's `reason`) so that
every published photography album can post unattended, once its build has a hold
window, Facebook crosspost, alt text, and Nino's explicit Collab choice — this is that build.

```bash
# 1. build (dry-run first — no R2 upload, no queue write, no Graph/wrangler call).
#    Selection is delegated to select-gallery-photos.mjs (or --strategy <path>).
node scripts/social-publish/build-gallery-announce.mjs \
  --album-key Re7kho --series other --dry-run
#   → writes .temp/gallery-announce-<key>.dry-run.json (a meta-publish manifest)

# 2. build for real (appends ONE item to queue/gallery-announce.json — never
#    overwrites; refuses a duplicate album id instead of double-adding it):
node scripts/social-publish/build-gallery-announce.mjs --album-key Re7kho --series other

# 3. seed the new item to the Worker's KV without touching any item the Worker has
#    already started on (--replace is refused the moment anything has posted; this
#    merges only the ids KV doesn't have yet):
node scripts/social-publish/seed-kv.mjs --event gallery-announce --append --put

# The carousel stays blocked until Nino decides. `none` clears Collab; `nino`
# means @nino.chavez.photo; `handles` accepts one to three Instagram handles.
node scripts/social-publish/seed-kv.mjs --event gallery-announce \
  --collab Re7kho-gallery-announce --decision nino --put

# Change the caption of an item already in KV, while it is still held on both channels
# (e.g. to add a college result). Photos, alt text and schedule stay as queued; the
# account the item posts from decides the series. The builder reads the LIVE item and
# writes queue/<id>.captions.json (Instagram and Facebook captions); seed-kv re-checks
# held/held on the live queue and
# pushes with the same tick-window and re-read guards as --veto:
node scripts/social-publish/build-gallery-announce.mjs --album-key DWdCET --refresh-caption \
  --venue "Gregory Arena, Naperville"
node scripts/social-publish/seed-kv.mjs --event gallery-announce \
  --recaption DWdCET-gallery-announce --caption-file scripts/social-publish/queue/DWdCET-gallery-announce.captions.json --put

# Move a held item to another publishing account and set its Instagram collaborators
# (at most 3; an account cannot invite itself). The new account must be listed in the
# event's graph-routes.json entry, or the push is refused like any other:
node scripts/social-publish/seed-kv.mjs --event gallery-announce \
  --reassign DWdCET-gallery-announce --account flickday --collaborators nino.chavez.photo --put
```

**College albums state the result (Nino, 2026-09-26):** "this is college so not minors.
and the data can be sourced from therotation.tv which itself sourced from official
sources". `rotation-result.mjs` finds the match on The Rotation by the album's date and
both team names and adds one line, e.g. "North Central won 3-0." No set scores (The
Rotation has none). High-school, middle-school and club albums never state a result.

**College albums also @-tag both schools (added 2026-09-26).** `school-tags.mjs` reuses
`rotation-result.mjs`'s own match-finding (`findMatchupRow`) to resolve the album's two teams
to their Rotation slug keys, then reads each team's Instagram handle from the SAME
therotation.tv `socials` map (never scraped fresh here) — preferring `scope: 'program'` over
`scope: 'athletics'`, and `verified: 'graph'` only. Every candidate handle is re-confirmed
LIVE at build time via Instagram's own business_discovery lookup
(`GET /{flickday_ig_user_id}?fields=business_discovery.username(<handle>){username,name}`,
using the Instagram publisher token) — a handle The Rotation harvested but that changed since
is caught, not tagged stale. A handle that fails either gate (not graph-verified, or not
live-reconfirmable) is never tagged: it goes into the item's `school_tags.pending` — "for
Nino to add by hand" — surfaced on the `/review` page (see below), never invented.

Placement, per Meta's IG User /media reference (fetched 2026-09-26): a CAROUSEL's `children=`
parent container request lists `collaborators` but not `user_tags`; each carousel child's OWN
image-container request (`is_carousel_item=true`) is where `user_tags` belongs, and Meta
requires `x`/`y` (0.0-1.0) for an image tag. So confirmed school tags land on the FIRST
slide's own child container only (`applySchoolTagsToChildren` in build-gallery-announce.mjs),
at two fixed unobtrusive positions near the bottom edge (`x: 0.08`/`0.92`, `y: 0.92`) —
never on later slides, never on the parent. `worker/src/index.js`'s `tagParams` was split
into `collaboratorParams` (parent + IMAGE/REELS) and `userTagsParams` (each carousel child's
own request, and IMAGE/REELS) to match.

The Instagram caption also gets one mention line ("@nccwomensvb · @mubigblue"), college +
Instagram-only — the Facebook caption never carries one, since a bare @handle doesn't resolve
on Facebook. High-school, middle-school and club albums get no school tags of any kind — the
women's college hub's `socials` map has no high-school entries to begin with, and
`schoolTagsForAlbum` refuses before any network call for a non-college album regardless.

**`--series` is required, not defaulted — re-checked 2026-09-26, still true.** The
routing field is `album_settings.gallery_scope` (confirmed the table/column: letspepper's
own `src/lib/gallery.ts` queries it directly — `.eq('gallery_scope', 'lpo')` — to build
letspepper.com/gallery's own LPO listing). No PUBLIC read exposes it:
- The photography site's `getAlbumSettings()` reads it with the anon key (RLS-gated), but
  only to decide unlisted-vs-public internally — `/albums/[slug]`'s page load never
  returns `gallery_scope` in the data sent to the client (checked its `return {}` block,
  2026-09-26), and `/api/ai/albums` doesn't select it either.
- letspepper's own `fetchLPOAlbumKeys()` DOES read it successfully — but with
  `SUPABASE_SERVICE_ROLE_KEY` (this repo's own `.env.local`), which bypasses RLS
  entirely. That's a privileged credential this build script doesn't otherwise touch (it
  reads the photography site over public HTTP, no DB creds, by design — see the "no DB
  creds" line above); wiring it in would be a real change to this script's trust boundary,
  not a routing tweak, so it isn't done here without Nino's say.
- What would close the gap without that: the photography site adding `gallery_scope` to
  `/albums/[slug]`'s returned page data (it's a routing label, not sensitive — the
  high-school-volleyball concern above is about which OWNED account announces, not about
  hiding the field) — or a small public field/route exposing it by album key.

Until one of those ships, `--series` stays required for factual caption treatment only.
Every gallery announcement now publishes from `flickday.media`, regardless of series.
No Collab is added by default. Each carousel starts with `collab: { "status": "ask" }`
and waits for Nino to choose No Collab, @nino.chavez.photo, or one to three other valid
Instagram handles. Its linked Story waits for the carousel and never carries collaborators.

**The hold window.** Every item is created `status: "held"` with `holdUntil` (default
2h out — Nino, 2026-09-26: "2 hours" (was 12h until then); `--hold-hours` to change it) —
hold-shape.mjs's `holdBlock()` refuses BOTH
destinations in both publishers (post-reels.mjs and the Worker) until it passes, and
`--force` does not open it. Once `holdUntil` passes the item becomes ordinarily
publishable — nothing has to flip its status back to `pending`. The Collab question is a
separate, non-expiring gate: `collab-shape.mjs` blocks both publishers until it is decided.

**`scheduledAt` is a SEPARATE timestamp, not a copy of `holdUntil`** (fixed 2026-09-26 — it
used to be the same value, so a hold clearing at 2am published at 2am, any hour). The Worker's
`eligibleNow()` gates a scheduledAt item on that field alone, never on `ALLOWED_HOURS_CENTRAL`, so
`scheduledAt` is computed once at build time as the first `ALLOWED_HOURS_CENTRAL` slot (noon or
5pm America/Chicago, in daylight and standard time alike) at or after
`holdUntil` (`nextAllowedSlot()` in notify.mjs) — a morning hold clears and posts at that day's
noon-Central slot; a hold clearing after the last slot posts the next day's first one. This is
also what the HELD phone alert's "Posts \<slot\>" title and `/review`'s "Next posting slot"
both read directly off `item.scheduledAt` — one field, never re-derived, so the alert can't
promise a time the Worker doesn't actually gate on.

**Kill a bad pick** before it posts:

```bash
node scripts/social-publish/veto-announce.mjs --album-key Re7kho --reason "wrong gallery scope" --dry-run
node scripts/social-publish/veto-announce.mjs --album-key Re7kho --reason "wrong gallery scope"
```

This only edits the LOCAL queue file. If the item was already seeded to KV
(step 3 above already ran for it), the veto has to be repeated directly against
KV — `--append` never touches an item KV already has — the script prints the
`wrangler kv key get` / hand-edit / `--put` steps when this applies. Once an item is
seeded, the phone alert's own Cancel button (or `/review` — see below) is the ordinary
path; this CLI is for before that, or from a machine that has the repo but not a phone.

Gallery announcements, automatic album carousels and top shots default to the
[Instagram limit of 20](https://developers.facebook.com/documentation/instagram-platform/content-publishing).
Use `--count` for a smaller ceiling. Fewer than two usable photos stops a build.
The vision picker may leave slots empty. It favors distinct players in strong frames.
Jersey numbers and uniform colors help spread nearby picks across players when available.
These cues never generate names or tags. Top shots retain engagement order.
Explicit album keys retain their requested order.

**Photo selection** (select-gallery-photos.mjs, rewritten 2026-09-25, orientation/time
source switched 2026-09-26). The model's own quality sub-scores are unusable — on
Re7kho, composition_score has only 3 distinct values across 120 photos, and model
"sharpness" correlates with pixel-measured focus at Spearman 0.10. The default
strategy no longer reads them at all:
1. Classifies every clean photo's orientation from the album API's own `aspect_ratio`
   field (added 2026-09-26 — verified live: `curl .../api/album-photos?albumKey=Re7kho`
   returns `"aspect_ratio": 0.667` at the photo root; >1 landscape, <1 portrait, per the
   site's own migration comment) — no download needed for this step at all. Computes the
   album's majority orientation from that (Instagram crops every carousel slide to slide
   1's aspect ratio, so a mixed set gets cropped badly), THEN downloads the CF `medium`
   variant only for majority-orientation photos, to compute a deterministic sharpness
   score (variance of a 3×3 Laplacian on a downscaled grayscale) and drop the bottom
   third. A minority-orientation photo is never fetched. The alcohol/smoking hard block
   is unchanged. A photo missing `aspect_ratio` (a legacy row predating the backfill)
   falls back to the old download + EXIF read, so nothing regresses for a gap album.
2. Shortlists up to 42 photos spread across `play_type` and across time in the match
   (`photo_date`, now a real field returned alongside `aspect_ratio` — falls back to
   `created_at` for a photo without one; see the module header for the fixed API gap this
   replaces), with a few celebration slots reserved and burst near-duplicates collapsed.
3. Sends a numbered contact sheet of the shortlist to a vision model
   (OpenRouter, default `VISION_MODEL` in `select-gallery-photos.mjs`) and asks for
   up to 20 strong, distinct frames in posting order plus a one-line reason each. Falls back to shortlist
   order (by sharpness) on any failure — a model OpenRouter has retired, bad JSON, an
   out-of-range index, too many picks — and says so in the manifest. Cost on Re7kho:
   **$0.0007** on 2026-12-15 (well under the $0.05/album target), from OpenRouter's
   own reported `usage.cost`.

Re-run against the live Re7kho album 2026-09-26 (after the `aspect_ratio`/`photo_date`
switch): still 10 of 120, majority orientation still portrait (90 vs. 91 before — one
photo's hard-block status shifted because the album was re-enriched again between runs,
changing its caption text), same drop counts (29 by orientation, 30 by sharpness), same
cost band ($0.0012), no fallback either time. 6 of the 10 final slides differ from the
2026-09-25 run — that tracks the caption/metadata changes from re-enrichment, not a
change in the selection logic: the full regression suite (including a frozen 2026-09-25
fixture of the same album) still passes unchanged, and a new orientation-source test
confirms a minority-orientation photo is never downloaded.

The pre-rewrite strategy (quality-score-if-usable, else the caption
action/emotion heuristic) is kept, unmodified, as `selectGalleryPhotosByCaption`
— pass `--strategy caption` to build-gallery-announce.mjs to use it instead.
`--strategy vision` (the default) or a path to another module both still work.

**Alt text** (alt-text.mjs) is the photography site's own `alt_text` for the photo,
which `/api/album-photos` returns and which is written with no jersey numbers or
player names. A photo without a usable one gets the opening sentences of its search
caption, taken whole and only while they name no number, name or quoted signage;
if the first sentence fails that, it gets one fixed generic sentence. The builder
never edits a sentence to make it fit: cutting numbers out is what queued "including
and, huddle" for album vKoEKp on 2026-12-15.

**Facebook crosspost of a carousel** has no native multi-photo post type on
Facebook's side. The Worker uploads each image child as an UNPUBLISHED photo
(`published=false`, one `alt_text_custom` each) via `/{page-id}/photos`, then
attaches every resulting photo id to ONE `/{page-id}/feed` post via
`attached_media` — the same two calls this file's own 2026-07-29 capability
probe verified live (see "Facebook Page photo album" below). `published=false`
only works with a real Page token (that same probe); the Worker now checks for
that and refuses explicitly, before uploading a single photo, rather than
failing opaquely partway through when only the System User token resolves.
**Not carried over: a Collab on the Facebook side.** The Worker only sends Page
collaborator invitations on Reels (`inviteFacebookCollaborators`) — a carousel
crosspost posts with no Facebook-side collaborator at all.

**Cloudflare plan.** The account's own billing/subscription API endpoints
(`/accounts/{id}/billing/profile`, `/accounts/{id}/subscriptions`) both refuse this
project's `Cloudflare account-ops claude-code` token with `10000 Authentication error` —
that token can't read billing directly, and there is no dashboard access from here.
Inferred instead from a fact the token CAN read: this account already runs 19+ active
Cron Triggers across other Workers (`atelier-cron` alone has 5, `rally-hq-cron` has 11,
plus `letspepper-reels-worker`, `supabase-watch`, `fleet-obs`) — Cloudflare's published
limits cap the Workers **Free** plan at 5 Cron Triggers per account, so an account
running 19+ successfully is not on Free. That makes this **Workers Paid** (or higher),
whose default subrequest budget is 10,000/invocation (up from 1,000 pre-2026-02-11) —
comfortably above the ~43-subrequest worst case below. Treat this as strong circumstantial
evidence, not a confirmed dashboard read; re-verify from the dashboard before removing the
budget mechanism below.

**The tick is bounded and resumable regardless of plan** (2026-09-26), so the plan-tier
uncertainty doesn't matter in practice. `SUBREQUEST_BUDGET` (wrangler.jsonc var, default
**40** — conservative, under the Free plan's 50/invocation external-call cap even though
the evidence above points to Paid) caps the external (Graph + ntfy) subrequests one
invocation will spend; `makeBudget()` in src/index.js is the counter, created fresh per
invocation (never module state — a reused isolate must not inherit an earlier run's spent
budget). One gallery-announce tick's real worst case, external calls only:
- 20 IG child containers + 1 parent + up to 15 status polls + up to 4 publish retries
  (~40), plus 1-2 Page-token lookups + 20 unpublished Facebook photos + 1 feed post + up
  to 2 ntfy.sh notifications (POSTED/FAILED per channel) ≈ 65.

Hitting the budget mid-build throws a `Deferred` (caught wherever "still transcoding"
already is — never a terminal error) and the NEXT tick resumes rather than re-creating
anything already built:
- Each IG carousel child's container id is now persisted to `item.ig_child_container_ids`
  as it's created (new field — previously held only in memory, so a slow/interrupted
  build would have re-created every child from scratch on retry). `buildContainer`'s
  CAROUSEL branch resumes from `childIds.length`, not zero.
- Facebook's `item.facebook_photo_ids` already worked this way; it now also flips
  `facebook_status` to `'building'` on the first uploaded photo, so a partial upload
  is visible as "building," not "pending," to /status and to a human reading KV.
- `seed-kv.mjs`'s `PUBLISH_STATE`/`started()` now include `ig_child_container_ids`, so
  `--replace` can't silently drop that partial progress and force a re-build.
- Tested with a real two-tick resume (`worker/test/gallery-announce-notify-budget.test.mjs`):
  budget 2 creates exactly 2 of 3 IG carousel children and defers; a second tick with a
  fresh budget creates only the missing third child and the parent, never re-creating the
  first two.

KV's 1-write-per-second-per-key cap still applies to `uploadFacebookCarouselPhotos`'s
per-photo `persistQueue` calls; Cloudflare's docs give the limit but not the failure mode
for a second write within that second, and this branch didn't change that — it's the
Graph-call side of the budget that made 10-slide carousels risky, and that's now bounded.

**Collaborators — the `collaborators` create parameter is confirmed from Meta's
own docs (fetched 2026-09-25):** the IG User `/media` reference lists it as "A
list of up to 3 instagram usernames as collaborators on an ig media. Not
supported for Stories" — matches what this file already called
"community-confirmed," now first-party. **An invite is NOT automatic
acceptance**, also from Meta's own docs: the IG Media `collaborators` edge
(`GET /{ig-media-id}/collaborators`) reports each invite's `invite_status` as
`Accepted` or `Pending` (no `Declined` value is documented — an earlier draft
of this note claimed one, sourced from third-party blog posts, not Meta; that
claim is withdrawn). That same page states plainly that **create, update, and
delete are all "not supported"** on this edge — Meta documents no API call
of any kind to accept or decline an invite. **flickday.media has to accept
the invite from inside the Instagram app itself** (its notifications) before
it shows as a co-author. Nothing in this pipeline can do that for them, and
nothing in Meta's docs suggests it's possible to automate.

**Phone notifications (ntfy.sh, 2026-09-26 — Nino chose "phone notification" over Slack
or email).** `notify.mjs` is the one module both local scripts and the Worker send
through — it has no `node:` imports, so it bundles into the Worker without
`nodejs_compat`; local scripts read the topic from `NTFY_TOPIC` or `op read
'op://Developer Secrets/ntfy gallery-announce/credential'` themselves (notify.mjs never
looks it up). A notification failure is always logged and never blocks or fails a
publish.

**Alert text was rewritten 2026-09-26** after Nino read the live HELD alert on his phone:
"i'm confused on what i'm supposed to do... hard to distinguish info from action." The rule
now: say the outcome first, put the one action behind a button, and never print a terminal
command into a phone alert (the pre-2026-09-26 shape did all three wrong). Four events:
- **HELD** — sent by `build-gallery-announce.mjs` right after it appends a new item
  (non-dry-run only). Title: "Posts \<next ALLOWED_HOURS_CENTRAL slot at/after holdUntil, in
  America/Chicago\>: \<short album name\> (N photos)". New gallery carousels say:
  "This post is waiting for your Collab choice. Choose in Review. It will not post until you
  decide." Two ntfy Action buttons (not a click on the body alone) — **Review** (opens `/review`)
  and **Cancel post** (one-tap `POST
  /review/cancel`, `clear=true` so the tap also dismisses the notification) — plus tapping
  the body itself also opens `/review`. If `REVIEW_KEY` can't be resolved: sends the title
  and "Nothing to do. It posts on its own." with no click and no action buttons, and logs
  why — never a fallback command in the alert body.
- **POSTED** — the Worker, once per channel that actually published. Title: "Posted: \<short
  name\>". A View-on-Instagram/View-on-Facebook button opens the real permalink (Instagram:
  one extra `GET .../{media-id}?fields=permalink`, counted against the tick's subrequest
  budget; Facebook: a constructed `facebook.com/{post_id}`, or `/watch/?v={id}` for a Reel,
  rather than a second Graph call). The Instagram destination's body carries a one-line
  reminder to accept the Collab as flickday.media (Meta gives no API to accept an invite —
  see "Collaborators" above) — the Facebook destination never shows it, since a carousel
  crosspost carries no Facebook-side Collab at all.
- **FAILED** — the Worker, only on a TERMINAL error (never a budget-deferred "resumes next
  run" note). Title: "Didn't post: \<short name\>". High priority, a Review button.
- **VETOED** — confirms a cancel: "Cancelled: \<short name\> — won't post." `veto-announce.mjs`
  (local CLI) always says LOCAL ONLY, since it never touches KV. The Worker's `/review/cancel`
  reaches KV directly and does NOT say LOCAL ONLY. **`seed-kv.mjs --veto` itself sends no
  notification at all** (checked 2026-09-26 — SETUP.md previously claimed it did; that was
  never true of the code, only of the intent).

"Short album name" is the event/matchup segment of the standard name ("JCA at ACC" out of
"HS Girls VB - JCA at ACC - 09-22-2026") — `gallery-announce-caption.mjs`'s `shortAlbumName()`,
the same album-name parser the caption itself uses, so there's one parser, not two. Account
slugs, veto commands, and ntfy Tags are never shown in HELD's title/body — Tags render as a
visible "Tags: ..." line, which is exactly the extra-things-to-read Nino's correction was
about, so HELD carries none.

Other events sharing this Worker (the legacy reels drip) never notify — gated on the
literal event slug `gallery-announce` (`notifiable()` in `worker/src/index.js`), so
nothing about those campaigns changes.

**`/status` now reports `held` and `pending` correctly.** `item.status` stays the literal
string `'held'` forever — nothing flips it back once `holdUntil` passes (that's the whole
point: eligibility is checked live, not by a status transition) — so counting by that
string alone would show an elapsed, about-to-publish hold as still "held." `/status` now
uses `isHeld()` (the same live check the publishers use) to split `held` (still blocked,
with each item's `id` + `holdUntil` in `heldItems`) from `pending` (would be picked up by
the next tick, including an elapsed hold). Same split on the Facebook side.

## Companion Story (2026-09-26)

Every gallery-announce build now ALSO produces one Instagram Story per carousel — so schools
and followers see the new gallery in Stories too, not only in the feed. `companion-story.mjs`
owns the design; this section is the operative summary.

**One Story per carousel, linked to it.** `build-gallery-announce.mjs` appends the Story item
right after its carousel to the SAME queue (`id: "<album-key>-gallery-announce-story"`,
`linked_item_id` pointing at the carousel's own id) — same account, same `holdUntil`, and
`scheduledAt` set to the carousel's own `scheduledAt` plus `STORY_DELAY_MINUTES` (15). /review
and the HELD phone alert (now titled "... (N photos + Story)") show it next to its carousel.

**Image.** A fresh 1080x1920 render of the carousel's lead (first) slide, a bottom scrim, and a
small matchup + date overlay parsed the SAME way the caption is (`gallery-announce-caption.mjs`'s
`parseAlbumName`, so the two can never disagree). Uses the PHOTOGRAPHY site's own type system
(Montserrat display / Inter body, charcoal + gold — DESIGN.md), not Let's Pepper's Bebas
Neue/Anton stack, because a gallery-announce album can post from either owned account. Rendered
with Playwright + this repo's established `story-assets/preflight.mjs` machinery
(localFonts/assertPageReady/verifyPng) — the same renderer every other social image here already
uses — at deviceScaleFactor 1, so the written file is exactly 1080x1920, not the 2x-supersampled
size the more heavily typographic Let's Pepper renders use. `montserrat-700.woff2` /
`inter-{400,600}.woff2` were added to `story-assets/fonts/` for this (copied from the photography
site's own self-hosted font and from the `@fontsource/inter` package already a dependency here —
no new network fetch at render time). Dry run: rendered next to the manifest
(`.temp/gallery-announce-<key>-story.dry-run.png`, `--story-out <path>` to override) so it can
be opened and eyeballed before anything is queued — this DOES fetch the real lead photo over
the network (there's no way to preview a real image without decoding it), unlike the rest of a
dry run, which never touches R2 or fetches photo bytes. Real build: rendered to a scratch temp
file, then uploaded to R2 exactly like a carousel slide (`r2PutLocalFile()`).

**Crop — revised 2026-09-26 (coordinator device review of the first DWdCET render, in two
passes).** Pass 1: the shipped version was a bare full-bleed `object-fit: cover` on the theory
that a crop keeps the photo as the whole frame (DESIGN.md: "the chrome must never compete with
the photograph") and never introduces a letterbox bar. The crop MATH was fine — a 2:3 portrait
source into 9:16 crops the sides only, never the top — but the rendered PNG still showed the
volleyball sliced by the frame's own top edge, because the ball sat hard against the top edge of
the ORIGINAL photograph's own composition: zero object-fit crop still means zero margin, and a
real device doesn't render this reliably either (the coordinator's own words, citing HDR-camera
compression, safe-area insets, and OS differences). Fix 1: a full-bleed BLURRED backdrop of the
same photo (`object-fit: cover`, `filter: blur(60px) brightness(0.55)`) behind a sharp foreground
copy fit with `object-fit: contain` — the entire original photograph, always, regardless of
aspect ratio, so nothing framed close to an edge in-camera can ever be sliced by this render.

Pass 2 (same review, a second code-review pass on that fix): containing the WHOLE photo into the
FULL 1080x1920 canvas stopped the slicing but not the underlying visibility problem — for
DWdCET's own served dimensions (1600x2399), the contained image centers at y=150-1769, clear of
the canvas's own edge but still 100px inside the 250px header zone `SAFE_TOP` names below. The
ball that used to be sliced now sat under the app's own header instead. Fix 2: `.photo` is now
itself constrained to `top: SAFE_TOP, height: SAFE_BOTTOM - SAFE_TOP` BEFORE `object-fit:
contain` runs — the entire photo sits inside the exact same safe box the text does, for any
source aspect ratio. The backdrop is NOT constrained this way (it's blurred atmosphere, never
content a viewer needs to actually see). Verified across three real lead photos, all re-rendered
and opened at phone size after fix 2: DWdCET (portrait, 1600x2399 — the ball now sits with
generous margin below the header line, not merely below the canvas edge), Re7kho's own
vision-picked lead (portrait, near-9:16), and a genuinely landscape Re7kho photo
(`acc-v-jca-02`, aspect_ratio 1.5, a full team lineup) — the landscape case shows the most
blurred margin (expected: the least 9:16-like source) and still crops nothing. Same technique
Instagram's own composer already applies automatically to a non-9:16 upload, so it reads as
normal rather than a compromise.

**Safe area — added 2026-09-26, same review.** Instagram's own chrome covers roughly the top
~250px of a Story (profile header) and the bottom ~300px (reply/message bar) — device- and
app-version-dependent, so these are conservative bounds, not exact ones.
`companion-story.mjs`'s `SAFE_TOP` (250) / `SAFE_BOTTOM` (`STORY_HEIGHT - 300` = 1620) name
them; the frame's own bottom padding is derived from `SAFE_BOTTOM`, not a second number kept in
sync by hand. The first render's text sat at ~1665-1810px — inside the bottom zone — before this
fix. `measureOverlayBox()` renders the same HTML headlessly and returns any element's real
bounding box, so tests assert `.stack` (the text — a short matchup, a long one that wraps to two
lines, and no date line at all) stays inside `[SAFE_TOP, SAFE_BOTTOM]`, without eyeballing a
screenshot every time this changes. `.photo`'s own CSS box is NOT the right thing to check the
same way — it's fixed by CSS at `[SAFE_TOP, SAFE_BOTTOM]` regardless of the source image or its
object-fit value, so that check would pass unconditionally (a third review pass caught this: it
would even pass under `object-fit: cover`, which crops real content while the element box stays
put). `measureDrawnPhotoBox()` instead computes the photo's ACTUAL drawn extent from its
`naturalWidth`/`naturalHeight`, its element box, and its computed `object-fit` — tests assert
that drawn extent (not the element box) stays inside the safe area for a 2:3 portrait, a
near-9:16 portrait, and a landscape source, plus a computed-`object-fit === 'contain'` check and
a control test that proves the same 2:3 case DOES fail this check under `object-fit: cover` —
the regression class code review was worried about.

**Tags.** `user_tags` (mentions) — both schools' CONFIRMED handles (school-tags.mjs's `tags`,
never `pending` — the same two-gate rule the carousel's own tags follow) plus
`flickday.media`. **No caption, no collaborators, no sticker of any kind** (link/poll/location)
— confirmed directly against Meta's IG User /media reference (fetched 2026-09-26): a Story
does not support them. `user_tags` on an image/video Story IS supported (Meta added it to that
endpoint 2025-07-09; x/y is "required for images, optional for stories") — this corrects
worker/src/index.js's own prior comment, which said Stories took "media only," true when it was
written and no longer true of the API. `buildContainer()`'s STORIES branch now sends
`user_tags` the same way a carousel child does.

**Vetoing or refusing the carousel also stops the Story.** `veto-shape.mjs`'s `veto()` now
cascades forward: vetoing an item also vetoes any item whose `linked_item_id` points at it — so
`seed-kv.mjs --veto`, `/review`'s Cancel button, and `veto-announce.mjs` all stop the Story for
free, with no second veto call. Vetoing just the Story on its own does NOT cascade back to the
carousel (an operator may want the gallery announced without its Story).

**The route gate refuses a Story until Nino approves Stories specifically.** The standing
"gallery-announce" route was approved for carousels (see its `reason` above) — Stories were
never asked about. `route-shape.mjs`'s `coversMediaType()` is the rule: an entry with no
`media_types` field covers every media type EXCEPT `STORIES`; Stories need an explicit,
listed opt-in. Both route-gate.mjs (local) and the Worker's `routeRefusal()` (scheduled) enforce
this. **Same as any other route refusal, this goes TERMINAL, not "keeps waiting"**: the first
tick a Story's hold clears, `refuse()` marks it `error` with `route_error: "... does not cover
STORIES items ..."`, and — because `error` isn't one of `instagramPending()`'s eligible
statuses — nothing retries it on its own (this is the same "Anything else goes terminal" rule
the Route gate section above already documents for every other route refusal; a Story is not a
special case here). **To approve it, Nino adds ONE line to `graph-routes.json`'s
"gallery-announce" entry**:

```
"media_types": ["CAROUSEL", "STORIES"]
```

`seed-kv.mjs`'s `seedPayload()` copies `media_types` through into `meta.route` the same way it
already copies `expires` — the Worker cannot read `graph-routes.json` at all, so this is the
only path an approval can take to actually reach the deployed queue. **The approval alone does
NOT revive a Story already sitting `error`** — `seed-kv.mjs --event gallery-announce --revive
<id> --put` re-opens it (the same command any other route-refused item uses), and its
`scheduledAt` is already in the past by then, so it posts on the Worker's very next tick, not on
any particular schedule. A Story built AFTER the approval ships needs no revive; its route check
simply passes the first time it's checked.

**The linked-carousel dependency gate is separate from the route gate above, and is not
optional.** Even once Stories are approved, a Story never publishes before, or instead of, the
carousel it's linked to (`hold-shape.mjs`'s `linkedItemBlock()`, wired into
`worker/src/index.js`'s `postDuePending`): while the carousel is still `held`/`pending`/
`building`, the Story simply isn't due yet (no state change, tried again next tick); once the
carousel is `posted`, the Story is due; if the carousel goes permanently dead first (`vetoed`,
or a terminal Graph `error`), the Story is marked terminal too, the same shape a route refusal
uses (`route_error`, e.g. "its linked post was vetoed"). Added after code review caught that the
only original link between the two was a fixed 15-minute schedule offset, which does not survive
a carousel that fails, gets vetoed, or is simply still transcoding when the Story's own
scheduledAt arrives. `post-reels.mjs` (a separate, local publisher over the same queue shape)
respects this gate too — `--event gallery-announce --id <story-id>` was a real path around it
otherwise, since only the Worker's own tick checked `linkedItemBlock` before this.

**Reviving a route-refused carousel also revives its Story** (`seed-kv.mjs`'s `revive()`), but
ONLY when the Story's own `route_error` came from THIS dependency gate ("its linked post failed
to publish" / "was vetoed") — a Story refused for its own, separate reason (say, its own
`media_types` approval is still missing) needs its own `--revive <story-id>` regardless of what
happens to its carousel. Without this cascade, reviving the carousel alone would post it again
while its Story stayed stranded in `error`, needing a second, easy-to-forget `--revive` call.

## `/review` — see and cancel what's on hold, from a phone (2026-09-26)

The answer to "i don't understand the utility of ntfy or where i go to see what is on hold
to post" (Nino, 2026-09-26): before this, a HELD alert said a post was waiting, but the only
places to check it were `/status` (JSON, behind `TRIGGER_KEY`, no photos or caption) and
`queue/gallery-announce.json` in the repo (needs a checkout). `GET /review?key=<REVIEW_KEY>`
is a server-rendered, mobile-first HTML page: every held/pending gallery-announce item with
its slides in posting order (the real R2 URLs), the Instagram caption, the Facebook caption
too when it differs, each slide's alt text, the publishing account (by handle, not the
`accounts.json` slug) and Collab, hold-until and the next posting slot in America/Chicago,
and status. The last few posted/vetoed/error items are listed too, collapsed under a
`<details>`, for context. No JS framework, inline CSS, dark neutral styling — the photos are
the content. An undecided carousel also asks: **Collab with @nino.chavez.photo**, **Someone
else** (one to three valid Instagram handles), or **No Collab**. `POST /review/collab` records
the choice with the same `REVIEW_KEY` authentication; then the ordinary timed hold and schedule
still apply. Stories state that they follow their carousel and cannot use Collab.

**Cancel** is a button per held/pending item — `POST /review/cancel` — that vetoes through
the *exact* function `seed-kv.mjs --veto` uses (`veto()`, moved to `veto-shape.mjs` so the
Worker can import it without pulling in `seed-kv.mjs`'s `node:` imports): one veto format,
not two. It redirects back to `/review` showing the item vetoed, and fires the VETOED ntfy
alert itself (this is the FIRST thing in this campaign that does — `seed-kv.mjs --veto` reaches
the same KV but sends no notification of its own; see notify.mjs's own header). A posted item
can't be cancelled — `veto()` itself refuses an id whose Instagram OR Facebook destination has
already posted — and neither can one with real in-flight progress on EITHER destination
(`reviewCancelEligible()`/`hasInFlightProgress()`): not just `status/facebook_status ===
'building'`, but also a Facebook upload that already has photo ids with no feed post yet, or an
Instagram carousel with child containers but no parent yet — a dual-destination item can be
Instagram-side `held` while Facebook is already mid-upload, and checking only the Instagram
`status` field (the first version of this endpoint's guard) would let that one through. The
page shows no Cancel button on either kind. The endpoint also accepts
`key`/`id`/`reason` as URL query parameters (not just the page's own form body), because
ntfy's one-tap Cancel-post action button sends a request with no form content-type — see
notify.mjs's `reviewCancelUrlFor()`. That shape is idempotent: cancelling an already-vetoed
item is a no-op (no second KV write, no second alert), so a retried tap or a double-fired
action button never sends two VETOED notifications.

**Auth is its own secret, `REVIEW_KEY`** — never `TRIGGER_KEY`, and it can never reach `/run`.
`?key=` on `GET /review`, a hidden form field on the Cancel POST (or the query string for the
ntfy action), constant-time compare (a fixed-length XOR loop — Node has no
`crypto.timingSafeEqual` equivalent this file can share between `node --test` and the Worker
without `nodejs_compat`), 403 otherwise. Every response — including the 403 and the redirect
— sends `Cache-Control: no-store`: the page shows unposted photos of minors, and nothing here
should ever sit in a shared or CDN cache.

**The HELD alert's Review/Cancel buttons carry `REVIEW_KEY` in the URL**, so the topic's
secrecy is no longer the only thing protecting this campaign — the review key is now equally
sensitive, because it travels inside every HELD and FAILED alert body.

**Order matters here, and it's the reverse of the usual "create the 1Password item, then wire
it up" habit.** `publish-album.ts` runs `build-gallery-announce.mjs` automatically the moment
an album goes public, and that builder embeds a Review/Cancel link into the HELD alert as soon
as `resolveReviewKey()` can read a value from ANYWHERE (env var or 1Password) — it doesn't know
whether the deployed Worker recognizes that value yet. Until the Worker is deployed with this
PR's code, EVERY `/review*` path falls through to its old catch-all, which returns a plain 200 for any URL —
tapping "Cancel post" would look like it worked and do nothing. So: deploy first, generate and
set the secret second, and only THEN create the 1Password item — never the other order, and
never create the 1Password item as a way to "reserve" the value before the Worker can use it.

```bash
# 1. Generate the value once.
REVIEW_KEY_VALUE=$(openssl rand -hex 24)

# 2. Set it on the ALREADY-DEPLOYED Worker (see "Arming gallery-announce" step 1 below —
#    do this after that step, not before). This is its own deploy of whatever code is
#    currently live, per Cloudflare's own docs (see step 1's own note on that).
cd scripts/social-publish/worker
echo "$REVIEW_KEY_VALUE" | npx wrangler secret put REVIEW_KEY
cd -

# 3. ONLY NOW create the matching 1Password item, with the SAME value — this vault's write
#    path needs the interactive user account, not the read-only service account the shell
#    exports by default (see the global secret-handling convention, "Read vs write mode"):
env -u OP_SERVICE_ACCOUNT_TOKEN op --account my.1password.com item create \
  --category "API Credential" --vault "Developer Secrets" \
  --title "Cloudflare letspepper-reels-worker review-key" credential="$REVIEW_KEY_VALUE"

# 4. Round-trip verify (mandatory for any secret write — see the global convention):
[ "$(op read 'op://Developer Secrets/Cloudflare letspepper-reels-worker review-key/credential')" = "$REVIEW_KEY_VALUE" ] && echo OK
unset REVIEW_KEY_VALUE
```

`build-gallery-announce.mjs` reads it at runtime — `REVIEW_KEY` env var first, else `op read
'op://Developer Secrets/Cloudflare letspepper-reels-worker review-key/credential'` — to build
the HELD alert's Review/Cancel links locally, exactly like it already does for the ntfy topic.
**Fails soft**: the item is already appended to the queue by the time this runs, so a missing
or unreadable key must never fail the build. Without it, the HELD alert still sends — just the
title and "Nothing to do. It posts on its own.," no click, no action buttons — and it logs why.
There is no terminal-command fallback in the alert body; the CLI veto commands above are still
there for someone at a terminal, they just aren't printed into the phone alert itself.

**Known gap — KV has no compare-and-set.** The same race `seed-kv.mjs`'s own header describes
for `--put` applies here too: a cron tick that already read the queue before a cancel writes
its own copy back can silently revert the cancel — found by code review 2026-09-26, before
this shipped (in two passes: the second pass found the first fix still had a gap on the
Facebook side, and found the fix's own code comment overclaiming what it catches). `/review/
cancel` carries two guards, neither of which closes the race — stated precisely, because the
first draft of this note said "narrows" without being specific about the actual hole that
leaves open:
- **Refuses inside the :55-:05 tick window** `seed-kv.mjs --put` already refuses in. This is a
  heuristic, not a guarantee: a slow carousel build (multiple container-status polls, retries
  with 8s sleeps) can still be running well past :05, and a manual `/run?force=1` can start at
  any minute this window doesn't cover at all.
- **Re-reads the queue immediately before persisting** and refuses if it changed since the
  first read. This only catches a write landing in the microseconds between this ONE request's
  own two reads. It does NOT detect a run that read the queue before the cancel request even
  arrived and is still working (and will write) after this check passes — both of the cancel's
  reads see the same stale value in that case, and the run's later write silently reverts it.
  Closing that fully would need a run-in-progress marker in KV that `/review/cancel` refuses
  against; not implemented here.
- **Refuses an item with real in-flight progress on EITHER destination** — not just an
  already-`posted` one, and not just Instagram's `status` field. A dual-destination item can
  have Instagram still `held`/`pending` while Facebook is already `building` (or holds upload
  progress with no feed post yet); the first version of this fix only checked the Instagram
  side and would have let such an item get "cancelled" while its Facebook upload kept running
  and completed anyway. `hasInFlightProgress()` (shared with `resumeIfBuilding`'s own resume
  check) covers both.

None of this closes the race outright — a cancel landing while a run is actively mid-write, or
racing the exact tick it lands in, is still theoretically possible. Don't describe a cancel as
guaranteed to land before treating it as done for a post that's about to publish.

## Arming gallery-announce

Armed on 2026-09-26: steps 1 and 2 were run (Worker deployed, secrets set from 1Password) and step 3 is wired. Steps 5 and 6 recur per post and per phone.
In order:

1. **Deploy this branch's code first.** Cloudflare's own docs: `wrangler secret put`
   "creates a new version of the Worker and deploys it immediately" — using whatever
   source is currently deployed. Ship `worker/src/index.js`'s notify/budget/resume
   changes and `worker/wrangler.jsonc`'s new `SUBREQUEST_BUDGET` var deliberately, before
   any secret goes in, rather than relying on a secret-put's side-effect deploy to carry
   the right code:
   ```bash
   npx wrangler deploy --config scripts/social-publish/worker/wrangler.jsonc
   ```

2. **Secrets, from the named 1Password items** (`Developer Secrets` vault; check field
   names first — see the global secret-handling convention — the pattern below assumes
   `credential`). Each `secret put` is its own deploy of the code from step 1, so three
   secrets means three small redeploys — expected, not a problem:
   ```bash
   cd scripts/social-publish/worker
   op read 'op://Developer Secrets/Meta Lets Pepper Instagram Publisher/credential' | npx wrangler secret put IG_ACCESS_TOKEN
   op read 'op://Developer Secrets/Meta Lets Pepper Page Publisher/credential'      | npx wrangler secret put FB_ACCESS_TOKEN
   op read 'op://Developer Secrets/ntfy gallery-announce/credential'                | npx wrangler secret put NTFY_TOPIC
   ```
   `TRIGGER_KEY` (guards `/status`, `/run` and `/run?force=1`) was reissued on 2026-09-26
   and its value is kept in 1Password as `Cloudflare letspepper-reels-worker trigger-key`.
   Before that it was rotated per use and never recorded, which left `/status` unreadable.

   **`REVIEW_KEY` is new, and its order is DELIBERATELY different from the three above —
   generate the value and `secret put` it here, THEN create its 1Password item, never the
   reverse.** See "`/review`" above ("Order matters here...") for the full sequence and why:
   creating the 1Password item first lets `build-gallery-announce.mjs` embed a Review/Cancel
   link in a HELD alert before this deployed Worker can recognize it, and until it can, every
   `/review*` path falls through to the OLD catch-all, which returns a plain 200 for any URL
   at all — tapping "Cancel post" would look like it worked and do nothing.

3. **How a publish on the photo site reaches this build.** The photography repo's
   `scripts/publish-album.ts` runs it when an album goes from hidden to public (since
   2026-09-26): it calls `build-gallery-announce.mjs --album-key <key> --series <lpo|other>`
   with the series from that album's own `gallery_scope`, then `seed-kv.mjs --event
   gallery-announce --append --put`. `--announce` there announces an already-public album,
   `--no-announce` skips it, and `LETSPEPPER_SOCIAL_DIR` points it at this directory if it is
   not at `~/Workspace/dev/apps/letspepper/scripts/social-publish`. The seed only stages the
   item: it cannot post until `/review` or `seed-kv.mjs --collab` records the Collab choice.
   By hand, the same build-and-seed steps are:
   ```bash
   node scripts/social-publish/build-gallery-announce.mjs --album-key <key> --series <lpo|other>
   node scripts/social-publish/seed-kv.mjs --event gallery-announce --append --put
   ```

4. **First seed.** `seed-kv.mjs --event gallery-announce --append --put` (above) is also
   the FIRST seed — there is no separate "first time" step; `--append` on an empty/missing
   KV key just adopts every local item (see `appendPayload`'s own header).

5. **Collab acceptance — only when Nino chose one.** The selected account must accept its
   own invite in Instagram; Meta offers no API to accept it. This is per post, not a one-time
   account-pair step. No-Collab gallery announcements have no invite to accept. The POSTED
   notification reports a selected Collab but does not confirm its acceptance.

6. **Subscribing on iPhone.** Install the ntfy app (App Store), then Subscribe to topic →
   paste the value from `op read 'op://Developer Secrets/ntfy gallery-announce/credential'`
   → server `ntfy.sh` (the default — don't add `https://`, the app expects a bare
   hostname). No account or sign-in; the topic itself is the only access control, which is
   why it stays in 1Password rather than in this file.

## Facebook Page photo album (photography gallery)

A real named album in the Page's Photos tab — the surface that gets browsed,
reshared, and tagged into long after a feed post scrolls away. Two API walls make
this a **hybrid**: you create the album shell in the composer, the script fills it.

**Verified live 2026-07-29 against Graph v25.0, both token types:**

| What | Result |
|---|---|
| `POST /{page-id}/albums` | `(#3) Application does not have the capability` — album creation is closed to Standard Access. |
| `@[<page-id>]` in a `message` | Token silently stripped, no `message_tags` returned. Mentioning another Page needs Page Public Content Access (App Review). |
| `POST /{page-id}/photos` `published=false` | Works — but only with a **Page** token, not the System User token (`(#200) Unpublished posts must be posted to a page as the page itself`). |
| `POST /{page-id}/feed` `attached_media[]` | Works — a multi-photo post, not a named album. |
| `POST /{album-id}/photos` | **Works.** Probed against the Page's own cover album and the photos deleted after. `(#3)` gates album *creation* only, not writes into an existing album. |

So the album name and the partner @mention are typed once in the composer (the
only place a Page mention registers), and `build-fb-album.mjs` bulk-uploads into
it. The script derives the Page token from the System User token at runtime — no
new secret.

**Or drive the composer.** `fb-composer.mjs` runs the whole album flow through
the logged-in `meta-setup` browse-tool profile with real mouse and key events —
that is how the Big Dig album (195 frames) was created on 2026-07-29. Run the
browser **headed**; headless clicks no-op on Facebook's menus. Read that file's
header before touching it, the selector quirks are all load-bearing.

```bash
browse-start --profile-name meta-setup        # headed, already logged in
node scripts/social-publish/fb-composer.mjs switch      # act as the Page
node scripts/social-publish/fb-composer.mjs click "Create album" partial
node scripts/social-publish/fb-composer.mjs typeidx 0 "<album name>"
node scripts/social-publish/fb-composer.mjs upload "Upload photos" "$(ls /path/frames/*.jpg | paste -sd, -)"
node scripts/social-publish/fb-composer.mjs clickxy 180 909    # Post
```

**Two limits the browser does NOT solve**, both verified 2026-07-29:
- **Tagging an unconnected Page is still manual.** The @mention typeahead
  resolves *connected* Pages only: "@Players Sport" opens nothing, and the
  composer's "Tag people" panel answers "No results" for any Page you don't
  already have a connection to. The mechanism works when you type it yourself —
  it just can't be driven from here for a partner org.

  **Corrected 2026-08-02: a *connected* Page CAN be driven from here.** The line
  that used to say otherwise was wrong. `@Flickday Media` resolved and inserted
  under automation on the personal-profile composer — see `fb-composer.mjs`'s
  header for the two rules (don't re-click after typing "@"; wait ~2.5s for the
  listbox to populate) and the span[spellcheck="false"] check that proves the
  mention resolved before you press Post.
- **An album story's caption cannot be edited past 80 photos.** Facebook's post
  editor refuses to save ("You can only add 80 photos to a post"), so a 195-photo
  album story is stuck with an empty message. Put the copy on a companion feed
  post or a comment instead — which is what last week's albums did anyway.

**Status: the upload loop is not yet live-verified.** Its capability probe
(`POST /{album-id}/photos`) was confirmed against a real album, but the Big Dig
album was ultimately built through the composer instead, so this script's
end-to-end run has never happened. Dry-run it and watch the first few before
trusting a full pass.

```bash
# 1. In the Facebook composer, as Flickday Media: Photos/Videos → Create album.
#    Name it, and type the @mention in the description (autocomplete, not @[id]).

# 2. Rank + report; uploads nothing.
node scripts/social-publish/build-fb-album.mjs \
  --album chicago-big-dig-2026-north-avenue-beach-1BlKk4 \
  --fb-album "Chicago Big Dig 2026" --dry-run

# 3. Upload. --resume retries only what failed.
node scripts/social-publish/build-fb-album.mjs \
  --album chicago-big-dig-2026-north-avenue-beach-1BlKk4 \
  --fb-album "Chicago Big Dig 2026"
```

Ranks by the gallery's AI quality score (sharpness + composition + emotional
impact) so the strongest frame lands first and becomes the album cover, and
writes a per-photo ledger to `queue/fb-album-<key>.json` so a rate-limit stop
resumes instead of double-posting.

**The brand-safety block list is close to inert and should not be trusted.** It
matches `beer`/`bottle`/`drink` against the AI caption, but those captions
describe play ("a player in brown digs a volleyball"), so a sponsor's beer deck
in frame will not trip it — the Big Dig run dropped 0 of 267. The real gates are
`--min-score` (13–22 of 30 on that album) and `photo_category` in the manifest,
plus your own eyes. This is inherited from `build-album-carousel.mjs`, where it
is equally ineffective. Image bytes go straight from Cloudflare Images
to Facebook as a multipart upload — no R2 hop, because Facebook takes binary
where Instagram needs a public URL.

**Two gotchas this surfaced in the existing carousel builder** (not yet fixed there):
- The gallery API now sits behind a Cloudflare bot challenge that 403s plain
  `fetch`, so `build-album-carousel.mjs`'s manifest read fails. This script falls
  back to running the same fetch inside the browse-tool browser.
- Quality scores are nested under `metadata`, not on the photo root, so the
  carousel builder's `qualityScore()` always returns null and it has been ranking
  by the caption heuristic on albums that were in fact scored.

## Prepare, verify, then publish an approved correction

Use the local publisher for an explicitly approved API correction. A one-off correction does not require changes to the scheduled Worker, cron, KV queues or standing routes.

1. Verify the selected credential against the known Page and Instagram IDs. Full access in Business Suite is not an OAuth token. Check granted scopes, target assets and expiry. An empty `/me/accounts` result does not disprove access when a direct linked-Page read succeeds.
2. Use the account's `token_ref` from 1Password. Keep credentials in process environment, never command arguments, logs, source or receipts. `post-now.mjs` resolves this reference when `IG_ACCESS_TOKEN` is absent. Direct `post-reels.mjs` calls require `IG_ACCESS_TOKEN` to be supplied for that account.
3. Put the approved content in a `release.json` and run `release-contract.mjs review` on it (see [Release contract](#release-contract)); then prepare the Reel with `post-now.mjs --release <release.json> --prepare-only --graph-route "<words>"`. The flag form, `post-now.mjs --cover <approved.jpg> --collab <confirmed_handle> --prepare-only` plus its ordinary account/file/caption/route arguments, has no record of what was reviewed. Prepare a companion Story separately with `--story --tag <confirmed_handle> --prepare-only`. A Story is a mention-bearing card, not a coauthor post or tappable Reel reshare.
4. Read `queue/adhoc.json`: both items must be `prepared`, with a saved `ig_container_id`, matching `ig_container_digest` and no error. Meta must report `FINISHED`. Preparation uploads public assets and creates containers; it does not call `media_publish`.
5. Publish the saved item with `post-reels.mjs --event adhoc --id <saved-id> --count 1`, using the same credential and Graph version. **Do not rerun `post-now.mjs` to resume:** that creates a new item. A timeout requires reconciliation of the saved container and account media before any replacement container is made.
6. Read the published ID back: compare the entire caption, open the permalink, and inspect the profile cover. Read `/{media-id}/collaborators` and report `Pending` separately from `Accepted`. Publish the prepared Story after the Reel succeeds, and inspect its live frame. An accepted Story `user_tags` payload is not proof of a visible/tappable sticker or notification delivery.
7. Only after replacement verification, and only with explicit replacement/deletion authority, delete the exact original ID. Save the old ID, replacement ID, deletion response and live receipts together. Keep an unaffected Facebook post; Business Suite can edit its cover separately.

Cover upload failure exits nonzero; a requested `cover_file` without `cover_url` blocks publishing. Uploads use an account/item prefix to prevent filename collisions. The route digest binds the cover and Story mentions as well as the existing caption/media fields. Publisher errors exit nonzero and leave the saved item for reconciliation; the ledger and live readback remain the publication evidence.

The 630 correction on 2026-10-02 used `GRAPH_BASE=https://graph.facebook.com/v26.0`. The default remains v25.0 for existing campaigns. Its Reel and Story reached `FINISHED` before publication; the Reel returned a pending Nick Maruyama invite. Account-specific instructions and receipts belong in `apps/630/630-marketing-automation/docs/internal/ops/META-PUBLISHING.md` and that repository's social draft folder.

## Instagram catalog music on Reels

`search-audio.mjs` reads Instagram's eligible audio catalog for the selected account.
It never uploads media, creates a container, changes a queue or publishes. Use these
commands to check access, find candidates, and refresh one track's metadata:

```bash
node scripts/social-publish/search-audio.mjs --account 630 --check-access
node scripts/social-publish/search-audio.mjs --account 630 --query "upbeat instrumental" --limit 10
node scripts/social-publish/search-audio.mjs --account 630 --id <selected-audio-id>
```

The default type is `music`; `--type original_sound` searches original sounds. Omit
the query to request the catalog's trending selection. Output is JSON. Preview URLs
are temporary (Meta says roughly 1.5 days); refresh metadata instead of storing a
preview URL as a publish asset. Listen before calling a result a suitable instrumental:
search words do not guarantee genre, energy or absence of vocals.

Credentials use the selected account's registered `token_ref`, or `IG_ACCESS_TOKEN`.
The access check reports token validity/type/expiry/scopes, the exact Instagram
identity, the direct Page link and an actual music search. It exits nonzero when
identity, validity or audio access fails. It makes GET requests only; successful search
does not establish successful attachment or publication. On October 17, 2026, 630's
saved **Page** token passed identity and audio search, despite the documentation naming
a User token. This is an observed result for that credential, not a promise that all
Page tokens work. Do not broaden permissions or silently use another account's token.

After Nino chooses a track, add `--audio-id <id>`, optionally `--audio-volume <1–100>`
and `--video-volume <1–100>`, to the ordinary authorized `post-now.mjs` command.
Use a video without an embedded music bed to avoid overlapping two songs. Volumes
default to Meta's 100 when omitted. The saved queue field is:

```json
"audio_configuration": { "audio_id": "<selected numeric ID>", "audio_volume": 60, "video_volume": 35 }
```

These example volumes are starting points, not an approved mix. The field reaches
the Reel creation request through both `post-reels.mjs` and the scheduler. It is
included in the approval/container digest. CLI prepared containers retain their
existing retry rules; the scheduler holds a saved container if its track or volume
configuration changes. Missing music permission fails the item; neither publisher
retries by dropping the music. Images, Stories, carousels and Facebook crossposts
with catalog audio are refused. Use a separate Facebook item if needed.

Meta's [Instagram Audio API](https://developers.facebook.com/documentation/instagram-platform/content-publishing/audio-api)
(fetched October 17, updated June 16, 2026) supports Facebook Login, a subset of
music cleared for third-party use, audio ID and the two volume controls. It does not
document a song-section/start-offset control or offer a combined Reel/audio preview.
Do not claim native-library parity, exact beat alignment, ad eligibility, or a
successful live attachment from a search result. Put the chosen ID and mix in the
release package's `audio_configuration` (see [Release contract](#release-contract)) before
preparing the unpublished container. Then publish the
saved item only within the user's approval and verify its live result.

## Ad-hoc one-shot post (no event, no schedule)

An ad hoc post goes out by hand unless Nino named the Graph API for it (the
`meta-publish` skill owns that choice). When he did, `--graph-route` carries his
words and is required — without it `post-now.mjs` refuses before it writes the
ledger, uploads, or calls Meta.

For anything Nino reviews before it goes out, publish from a reviewed package
(see [Release contract](#release-contract)) rather than from flags: the flags
below describe the post at the keyboard, and what was typed is what goes out.

```bash
# from a reviewed release.json — account, media, caption, tags, audio and delivery all come from the file:
node scripts/social-publish/post-now.mjs --release /path/to/release.json --graph-route "<Nino's words>"

# feed post (IMAGE from .jpg/.png, REELS from .mp4/.mov — inferred):
node scripts/social-publish/post-now.mjs --account letspepper \
  --file /path/to/graphic.jpg --caption "..." --graph-route "<Nino's words>"

# story (real mentions use --tag; no caption, coauthor or link sticker):
node scripts/social-publish/post-now.mjs --account letspepper \
  --file /path/to/story.jpg --story --tag confirmed_handle --graph-route "<Nino's words>"

# preview without touching anything:
node scripts/social-publish/post-now.mjs ... --dry-run
```

Wraps the same pipeline: appends to `queue/adhoc.json` (permanent ledger, in the main checkout),
uploads via `upload-r2.mjs` (default bucket `flickday-social`), publishes just
that item via `post-reels.mjs --id`. Reads the token from 1Password itself if
`IG_ACCESS_TOKEN` isn't set. Posts land in under a minute for images.

## Capabilities
- **Multi-account:** `--account <slug>` or per-item `account` field → posts to any owned IG account from the one token.
- **Facebook Pages, one-off (2026-11-27):** a reviewed `release.json` with a Facebook destination publishes a Reel or an image to the paired Page from `post-now.mjs --release`, with its own reviewed caption and the account's Page credential (`fb_token_ref`). See "Facebook Page destination (release.json)" above.
- **Facebook Pages:** Worker items with `"channels":["instagram","facebook"]` publish an image, Reel, or (2026-09-25) a CAROUSEL to the paired Page and preserve independent destination state. A carousel crosspost uploads each child as an unpublished photo then attaches them all to one `/feed` post (see "Gallery announcements" above) — needs a real Page token, not the System User fallback.
- **Facebook Reel collaborators:** matching owned collaborator handles become Page collaborator invitations; invitation errors are recorded without rewriting a successful Reel receipt. **Not extended to a carousel crosspost** — that publishes with no Facebook-side collaborator.
- **User tags:** item `user_tags: ["flickday.media"]` → `user_tags=[{username}]` on the post.
- **Collab:** item `collaborators: ["flickday.media"]` → co-author invite (reels/image/carousel; not Stories; public accounts only). `collaborators` is documented in Meta's IG User Media reference (rechecked 2026-10-02); on rejection the item is marked `error`, not silently retried without the invitation. Verified working on a five-image carousel 2026-09-21. An invite is not an accept: `GET /{ig-media-id}/collaborators` reports Pending/Accepted/Declined, and the invited account has to accept it itself — nothing here does that on flickday.media's behalf. **Supported is not approved:** an ad hoc Collab goes out through native Instagram unless Nino named the API for it — the route gate refuses it otherwise.
- **Alt text (2026-09-25):** `alt_text` on an item/child → Instagram's `alt_text` on a single image or an image carousel child (never video/reels/stories, confirmed from Meta's current IG media reference). `facebook_alt_text` → Facebook's `alt_text_custom` on an IMAGE post or each CAROUSEL child photo. See alt-text.mjs for how gallery-announce picks it.
- **Media types:** `media_type` = `REELS` (default) | `IMAGE` (`image_url`) | `STORIES` (`image_url` or `video_url`, optional `user_tags` mentions) | `CAROUSEL` (`children: [{media_type,image_url|video_url,alt_text}]`).
- **Stories:** published via the API since 2026-07-12 (Business accounts; `media_type=STORIES`). No caption, no collaborators, and no link/poll/location sticker — none of that is in the API (see STORIES-SPEC.md for the decorated-firehose design this doesn't cover). **Corrected 2026-09-26:** `user_tags` (mentions) IS supported on an image/video Story — Meta added it to the IG User /media endpoint 2025-07-09, x/y optional — see "Companion Story" above; this doc previously said Stories took bare media with no exception, which stopped being true then. Deletion is a separate authorized action: `DELETE /{ig-media-id}` is documented for posts, Reels and Stories with `instagram_manage_contents`. Story deletion was previously verified; Reel deletion was verified on the replaced 630 Reel on 2026-10-02. See [IG Media](https://developers.facebook.com/documentation/instagram-platform/reference/instagram-media).
- **Hold + veto (2026-09-25):** item `status: "held"` + `holdUntil` → neither destination publishes before that timestamp, in either publisher, even with `--force` (hold-shape.mjs). `status: "vetoed"` is the same gate, permanently, and (2026-09-26) cascades to any item whose `linked_item_id` points at the vetoed one — see "Companion Story" above. See "Gallery announcements" above; veto-announce.mjs is the CLI for it.

## Notes
- Queue is the source of truth; saved after every publish; posted items are skipped (no double-post).
- Reels ≤ 90s, 9:16. `share_to_feed=true` also drops reels on the grid.
- **op cleanup (deferred):** consolidate the duplicate Facebook (4) + Instagram (8) 1Password items into clean convention-named entries once the token + account truth is settled.
- **Upgrade (unattended):** move step 4 into a Cloudflare Worker cron (token as Worker secret, queue in KV/D1, media in R2). Same publish logic, no machine-on dependency.
