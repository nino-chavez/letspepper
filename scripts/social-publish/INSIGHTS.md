# Instagram insights

`letspepper-reels-worker` reads Instagram insights and stores them in the `social-insights`
D1 database. Two jobs do the reading: a daily one at 9:30 a.m. Central, and an hourly
Stories one at 45 minutes past each hour. Both only read. Each runs on its own cron, so
neither can publish, and a failure in either cannot stop a post.

It covers every account marked `insights: true` in the Worker's `ACCOUNTS` registry
(`worker/src/index.js`). Today that is @630volleyball.

Code: `worker/src/insights.js`. Schema: `worker/migrations/`. Tests:
`worker/test/insights.test.mjs`. The test fixtures keep the shape of real Meta responses
but carry invented numbers, IDs and city names: this repository is public, and 630's real
Insights live only in the database.

## What it records

| Table | One row per | Holds |
|---|---|---|
| `account_metric_days` | account, day, metric, source | Daily account totals |
| `account_snapshots` | account, day | `followers_count`, `follows_count`, `media_count` as read that day |
| `media` | post or Story | Every feed post, Reel and Story the jobs have seen, with the post's caption |
| `media_metric_snapshots` | post, day, metric | A post's or Story's lifetime totals, as last read that day |
| `audience_snapshots` | account, day, breakdown, dimension | Followers by city (Meta's top 45) and by age and gender, as read that day |
| `online_followers` | account, Meta day, hour | Followers online in each hour, as Meta labels it |
| `sync_runs` | account, run | Which job ran, what it read, its state, and any error |

A day is Meta's reporting day: midnight to midnight in America/Los_Angeles, the same days
Business Suite shows. A value Meta did not return is not stored, so a missing row means
"not observed", never zero.

Each daily run reads the account's profile counts. It re-reads the last seven complete
days, because Meta can revise a day for up to 48 hours. It reads the follower audience and
the last four days of online hours. It also reads the caption and lifetime totals of every
post published in the last 14 days. A later reading replaces an earlier one, and
`first_observed_at` keeps the first.

Each hourly run reads every Story that is live. A Story's insights disappear 24 hours after
it is posted, so the last hourly reading before then is its near-final result. Within one
day, a later reading replaces an earlier one.

## Metric names

Rows from the API carry `source = 'graph_api'` and Meta's own metric names: `reach`,
`views`, `total_interactions`, `likes`, `comments`, `saves`, `shares`, `replies`,
`reposts`, `profile_links_taps`, `accounts_engaged`. Follows and unfollows keep Meta's
breakdown names:

| Stored metric | Means |
|---|---|
| `follows_and_unfollows:FOLLOWER` | Follows that day |
| `follows_and_unfollows:NON_FOLLOWER` | Unfollows that day, including accounts that left Instagram |

On 2026-10-15 those two matched Business Suite's Audience > Trends for Oct 6, 7, 8 and 12.
The same check fixed the day window. Meta includes the window's end, so a window ending at
the next midnight returned two days summed. The job ends each window one second earlier.
With that window, reach and interactions for Oct 6, 7 and 12 equal Business Suite's.

Post metrics are lifetime totals. Each list was checked against live calls on 2026-10-15,
because Meta refuses the whole request when one metric does not apply:

| Kind | Metrics |
|---|---|
| Feed post | `views`, `reach`, `saved`, `shares`, `likes`, `comments`, `total_interactions`, `follows`, `profile_visits`, `profile_activity`, `reposts` |
| Reel | `views`, `reach`, `saved`, `shares`, `likes`, `comments`, `total_interactions`, `ig_reels_avg_watch_time` and `ig_reels_video_view_total_time` (milliseconds), `reels_skip_rate` (a percentage with a decimal), `reposts` |
| Story | `reach`, `views`, `replies`, `shares`, `follows`, `profile_visits`, `total_interactions`, `link_clicks`, `navigation`, and `navigation:tap_forward`, `:tap_back`, `:tap_exit`, `:swipe_forward` |

Reels do not report `follows` or `profile_visits`, and `crossposted_views` and
`facebook_views` failed outright, so none of those is read. `like_count` and
`comments_count` come from the post itself and need no insights permission.

Audience rows keep Meta's cut: its top 45 cities, and age by gender (`dimension` reads
like `18-24:F`). The cities cover only part of the followers, so never add them up as a
follower count. Online-hours rows keep Meta's own `end_time` and hour number. Which time
zone those hours are in has not been checked against Business Suite yet, so read them as
Meta's labels until it is.

Daily reach counts unique accounts for that day only. Never add daily reach together to get
a weekly or monthly reach.

## Business Suite history

Before the token could read insights, Sep 1 to Oct 14, 2026 was copied from Business Suite.
Those rows carry `source = 'business_suite'` and Business Suite's own measures:

| Stored metric | Business Suite measure |
|---|---|
| `views_including_facebook_crossposts` | Views, including Facebook crossposts. Not comparable with API `views` |
| `reach` | Daily accounts reached |
| `content_interactions` | Content interactions |
| `profile_visits` | Profile visits |
| `link_clicks` | Link clicks |
| `follows`, `unfollows` | Audience > Trends, per day |

The two sources stay in separate rows and are compared, not merged.
`import-business-suite-insights.mjs` turns a capture folder into the import SQL. It
refuses any capture whose daily follows and unfollows do not add up to Business Suite's
weekly totals.

## The dashboard

`630-instagram-insights` (`insights-dashboard/`) is a separate, read-only Worker over the
same database, for Nino and 630's director. Its Overview starts with three questions:
are more accounts seeing us, which posts deserve a closer look, and how did follower
numbers change? Persistent navigation opens Posts, Stories, Audience, and Data status.
The contextual help drawer explains each measure, how to read it, what to inspect next,
and what it cannot establish.

Overview defaults to seven reporting days. The window ends three days before today's
Los Angeles reporting date, leaving the two newest completed reporting days out. The
30-day option follows the same rule. Missing collection never moves these dates backward.
All recorded starts with the first recorded reach day and has no invented earlier period.
Reach is compared only when both complete periods are recorded. Follows and unfollows
each require all selected dates; net change requires both. Missing readings break chart
lines, remain visible in the tables, and are listed in Data status. Zero remains zero.

Posts has its own publication-date filter, ending today. An Overview action opens the
posts from the exact Overview dates and resets unrelated search/format filters. Rankings
use lifetime totals at each metric's own last reading; older posts are not labeled final.
Post details show those timestamps and the original Instagram link when available.
The list includes collected posts even when no metrics were returned. Collab posts started
by other accounts may be absent.

Stories covers publications in the last seven reporting days, independently of Overview.
It keeps link clicks and each navigation action separate; missing actions are not zero.
Expired Stories retain their last capture without claiming it is final. Audience combines
the selected follower-flow dates with separately dated follower-count and category
snapshots. City lists are partial; age does not identify parents or athletes. Online-hour
advice and the mismatched profile-link measure remain withheld. Ask the club director
for the current registration scorecard; no verified public scorecard destination is wired.

Data status separates the latest attempt from the last fully successful completion.
It computes the next check from the actual daily 14:30 UTC and hourly :45 schedules,
with Central-time labels that follow daylight saving. It flags overdue updates after a
one-hour daily or fifteen-minute hourly allowance. Individual metric timestamps remain
the source for freshness; a successful run does not refresh every old post.

Follower guidance compares follows and unfollows separately across complete periods of
equal length. It describes observed differences and suggests what to inspect; it does
not assign a cause or label a change statistically significant. Business Suite uses
its source-labeled daily readings through the last reported follower day. An incomplete
earlier period remains a baseline, even when native period totals are available.

An open dashboard checks for saved readings by reloading after five minutes. It waits
until the tab is visible and has been idle for one minute, with no focused form field
or open help/details. The current URL preserves page and filter choices. This refresh
reads the database; it does not trigger a new collection from Instagram.

### Dated follower handles

`/followers` reads complete owner exports from `follower_handle_snapshots`. The first
export is a baseline, with no additions or absences claimed. Later exports compare with
the preceding dated export. The reader can select a historical export, inspect Added or
Absent in later export, and search or page through the handles. This route uses the same
sign-in as the rest of the dashboard. It only reads the database.

These lists update after an owner export is imported, not through the daily aggregate
collector. A changed handle can appear as an addition and an absence. Absence alone
cannot establish an unfollow, age, graduation, ban, block, deletion, hacking, or bot
status. Activity between exports is invisible. Use known club records for program-stage
questions; do not infer age from a handle or photo.

**First real import remains pending.** Synthetic tests validate the importer and
comparison behavior. They do not establish that an actual owner export has been
obtained, that its format matches, or that Meta included every account.

To import an official export:

1. In Accounts Center, verify the selected profile is `630volleyball`. Request Followers
   and following, all time, JSON, to the owner's device. Preserve every archive part and
   the export preparation timestamp shown by the source. Do not substitute today's
   import time for an unknown export timestamp.
2. Keep raw archives and extracted files outside this public repository, under the
   private `630-instagram-tracking/owner-exports/<export-date>/` directory. Never commit
   real handles, screenshots, or raw JSON. Inspect the archive's profile identity and
   file inventory. The handle array itself does not identify the owning account.
3. Create `manifest.json` beside the extracted directory. The example below is a
   template: its timestamp is invented, and both verification flags must stay false
   until the account and complete file set have been checked against the owner export.

```json
{
  "version": 1,
  "account": "630volleyball",
  "source": "instagram_accounts_center",
  "exported_at": "2026-10-01T12:00:00Z",
  "date_range": "all_time",
  "format": "json",
  "account_verified": false,
  "all_parts_verified": false,
  "follower_files": ["connections/followers_and_following/followers_1.json"]
}
```

4. List every follower JSON path relative to the extracted directory. The importer
   scans for `followers.json` or `followers_N.json`, verifies the reviewed inventory and
   numbered sequence, and rejects malformed entries, duplicates and empty lists. It
   accepts arrays of `string_list_data` records, or a `relationships_followers` wrapper.
   An unfamiliar real format must be reviewed before extending the parser. These checks
   cannot detect a final export part that was never supplied or an omission by Meta;
   the complete-archive review is required. Preserve that review with the private files.
5. Run `node scripts/social-publish/import-follower-export.mjs --directory <extracted>
   --manifest <manifest.json> --receipt <new-validation-receipt.json>` from the repo.
   It validates only. Check the count against the source and investigate any discrepancy;
   the current profile total may have changed since the export was prepared.
6. With the existing Cloudflare account-ops secret supplied as `CLOUDFLARE_ACCOUNT_ID`
   and `CLOUDFLARE_API_TOKEN`, repeat with `--apply` and a new receipt filename. The
   importer uses bound parameters and one atomic row. It reads the saved handles and
   provenance back before writing a success receipt. Repeating the same import is
   idempotent; different content at the same export timestamp is rejected.
7. Verify `/followers` shows the export date, count and baseline/comparison state. Keep
   the receipt beside the source archives. Update the private tracker only after that
   readback succeeds. Request another export when the next comparison is needed.

The immutable row stores normalized handles and SHA-256 hashes of each source file.
One JSON value avoids partial multi-batch imports; the importer rejects values above
1.5 MB. This is smaller than a separate membership table for this account's current
size, while preserving the same set comparisons. No new write endpoint, cron, token,
or collection of follower profile attributes is introduced.

One passphrase signs a viewer in for 30 days. It lives in 1Password as
`Cloudflare 630-instagram-insights` and is the Worker's `DASHBOARD_PASSPHRASE` secret;
changing it signs everyone out. Sign-in attempts are limited to ten a minute per address.
Every response is uncached, unindexed, and served under a content security policy.

The Worker never writes: its queries are all `SELECT`, and a test fails otherwise. Its
`wrangler.jsonc` declares no migrations; this Worker's schema stays owned by
`worker/wrangler.jsonc`. `.github/workflows/deploy-insights-dashboard.yml` tests it on pull
requests and deploys it from `main`. Its tests use invented data only. Run `pnpm social:dashboard:test` for read-model,
request/authentication, and production-packaging checks. The packaging check runs the
pinned Wrangler bundle and includes a deliberately broken name-helper configuration. Run `node --experimental-default-type=module
scripts/social-publish/insights-dashboard/test/browser.mjs` under Node 22 for the
Playwright walk against a local workerd runtime and disposable D1 database. The browser
walk packages through Wrangler and freezes only its fixture clock, exercises desktop and phone states, and writes
captures to `.artifacts/insights-redesign/live-build` (locally ignored). It does not access
Instagram or production data.

## Reading the data

Run queries from the repo root.

```bash
pnpm exec wrangler d1 execute INSIGHTS_DB --remote --config scripts/social-publish/worker/wrangler.jsonc \
  --command "SELECT day,
       MAX(CASE WHEN metric = 'follows_and_unfollows:FOLLOWER' THEN value END) AS follows,
       MAX(CASE WHEN metric = 'follows_and_unfollows:NON_FOLLOWER' THEN value END) AS unfollows,
       MAX(CASE WHEN metric = 'reach' THEN value END) AS reach,
       MAX(CASE WHEN metric = 'total_interactions' THEN value END) AS interactions
     FROM account_metric_days
     WHERE account = '630' AND source = 'graph_api' AND day >= date('now', '-30 days')
     GROUP BY day ORDER BY day"
```

`GET /insights/status?key=<TRIGGER_KEY>` shows each account's last daily run and last good
one, the same for the Stories job, the latest follower count, and which days each source
covers.

## Running it by hand

`GET /insights/run?key=<TRIGGER_KEY>` runs the daily read now.
`GET /insights/stories?key=<TRIGGER_KEY>` reads the live Stories now.

`GET /insights/posts?key=<TRIGGER_KEY>&since=YYYY-MM-DD` reads every post published since
that day: caption and lifetime totals, paging back through the post list up to 200 posts.
The daily run reads only the last 14 days of posts, so this is how older posts get their
rows. Posts already read that Los Angeles day are skipped, so when a call reports
`postsRemaining` above 0, call it again until it reaches 0. It is recorded as a `range` run
and never alerts.

`GET /insights/run?key=<TRIGGER_KEY>&from=YYYY-MM-DD&to=YYYY-MM-DD` reads a range of past
days and skips posts. Optional `&account=630` limits it to one account. A range must end
before today in Los Angeles and covers at most 22 days. Backfill a longer period in
22-day pieces.

One run spends at most 45 Graph requests, which keeps it under the Workers Free plan's
cap of 50. A daily run spends about 31 for 630. If more than 26 posts fall in the 14-day
window, the run saves what it read and reports `stopped at the 45-request run budget`. A
Stories run spends one request plus two per live Story. A Graph request that has not
answered within 20 seconds counts as a failed read, so a hung request cannot keep a run
from recording itself.

A run started by hand returns its result to the caller. It never sends a phone alert and
never changes what the next scheduled run alerts about.

## Alerts

Every run records its job (`daily`, `range` or `stories`) and one of these states per
account in `sync_runs`:

| State | Means |
|---|---|
| `ok` | Everything requested was read |
| `partial` | Some reads failed or the run budget ran out; the rest was saved |
| `missing_scope` | The token lacks `instagram_manage_insights`. Profile counts and post likes are still saved |
| `token_invalid` | Meta rejected the token as expired or revoked |
| `error` | Nothing new was saved; `detail` says why |

A scheduled run sends a phone alert to `NTFY_TOPIC` only when an account's state differs
from the previous scheduled run of the same job. A problem that lasts several days alerts
once, and its recovery alerts once. A clean first run sends nothing. Token problems
(`missing_scope`, `token_invalid`) belong to the daily job: the Stories job neither alerts
on one nor compares against one, so an expired token sends one alert and its renewal one
recovery alert.

## The token

The job reads 630 with `IG_630_ACCESS_TOKEN`, the Worker's copy of `Meta 630 Publisher` in
1Password. That token must include `instagram_manage_insights`. The 630 repo owns the
renewal steps in `docs/internal/ops/META-PUBLISHING.md`. A renewal is not finished until
the Worker's copy is replaced too:

```bash
op read 'op://Developer Secrets/Meta 630 Publisher/credential' \
  | pnpm exec wrangler secret put IG_630_ACCESS_TOKEN --config scripts/social-publish/worker/wrangler.jsonc
```

Meta's data-access window ends 90 days after the last sign-in to the app. `debug_token`
reports it as `data_access_expires_at`. Renew before that date, or the job's state turns
to `token_invalid`.

## Not covered

- Which accounts followed or unfollowed. Meta reports counts only.
- Clicks on the profile's website link. Business Suite shows them, but the API's
  `profile_links_taps` returned 0 every day for 630 while Business Suite showed clicks on
  most days, so the number is stored but should not be read as link clicks.
- Posts another account published with 630 as a Collab collaborator. The API lists only
  posts the account itself published, so those never get rows. Checked on 2026-10-16 against
  Business Suite's top 12 posts since Sep 1 (captured 2026-10-15): 11 were in the API's
  list, and the missing one, a Collab carousel another account started, had the most views
  of the 12.
- What a post was about. Captions are stored; labeling posts by topic is a later step.
- Online hours on the dashboard, until two weeks are recorded and their time zone is
  checked.

## Unified Business Suite reports

The private dashboard also reads native Business Suite reports from the same D1
 database. `business_suite_reports` keeps each validated report, its native period
reach, Instagram-only and Facebook-crosspost views, link clicks, current follower
snapshot, historical weekly backfill, and top-12 lifetime post snapshot. Daily
observations also upsert into `account_metric_days` with `source = 'business_suite'`.
API rows remain independent. A newer observation wins; missing values cannot erase
observed values. Reports and real captions stay in private storage, never this repo.

`capture-business-suite.mjs` owns the browser capture. It checks the asset, Instagram
selection, rendered dates, six chart series, Audience > Trends follower totals, and
the Instagram Feed filter with descending displayed views. It rereads 14 source days
through yesterday in Los Angeles. `refresh-business-suite.mjs` imports the validated
report through the D1 query API with bound parameters, then reads back the saved report and affected daily values.
`business-suite-report.mjs` owns parsing and identity checks. `business-suite-import.mjs`
owns bound writes, following the API collector’s JSON parameter pattern. Set both
`CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_API_TOKEN` from the existing Cloudflare
account-ops 1Password item. The runner reads the database ID from `INSIGHTS_DB`;
it does not discover accounts or put the report inside SQL text.
See [D1 query parameters](https://developers.cloudflare.com/api/resources/d1/subresources/database/methods/query/)
and [D1 value and SQL limits](https://developers.cloudflare.com/d1/platform/limits/).

`scheduled-business-suite.mjs` runs that refresh unattended. launchd calls it every 30
minutes through the dotfiles launcher `instagram-refresh-run` (agent
`com.nino.instagram-refresh`); no model is involved. It captures once a day, after 9 a.m.
Chicago, and does nothing when yesterday is already stored. The private `tracker.json`
on the photo drive names the report to start from, and its pointer moves only after the
runner's receipt confirms the database readback.

| Situation | What it does |
|---|---|
| Drive not connected | Logs `waiting` and looks again in 30 minutes |
| Capture or import fails | Keeps the old report, records the failure, tries at most 4 times for that source day, 1, 2 and 4 hours apart |
| No good run for 6 awake hours | Operator's job alert emails the last log line once |

Meta publishes a day's follows on the Audience page hours before the Results chart (seen
2026-12-04: both blank at 9 a.m., Audience filled from 11 a.m.). When yesterday is in that
state, its follows and unfollows stay unreported, and the period totals must match exactly
with that day taken out. The next run stores it. `Daily Results/Audience follows mismatch`
therefore means a real disagreement and needs a look.

The log is `~/Library/Logs/instagram-refresh.log`. The local state is in
`~/.local/state/instagram-refresh/`; delete `state.json` there to allow more attempts the
same day after a fix. The drive path is in `~/.config/instagram-refresh/tracker-path`, and
a Mac without that file never runs the job.

Before writing to the database, the refresh also checks the new report against the one it
was built from. Daily values older than the 14-day recheck, finished months and the weekly
backfill must be unchanged. A month counts as finished only when its stored period
and its follower numbers both reach the last day. Until then each capture reads that whole
month again: Meta publishes the last day's followers after the 1st, and a run on the 1st may
never have happened. Before 2026-12-04 months were frozen on the 1st, so October and
November were missing their last day's follows and unfollows.

The Google
Sheet is a retained historical reference after database cutover; no dashboard query
reads it. A browser sign-in or source-layout failure preserves the previous database
report and is reported as failed. A successful API collection is separate from a
successful Business Suite refresh.

The capture always closes its own tabs, but that cleanup cannot hide what went
wrong. A failed capture writes `capture-failed.json` with the original error and
any cleanup error. `db-sync-failed.json` copies both, as `capture_error` and
`capture_cleanup_error`. A cleanup failure after a validated capture writes
`capture-cleanup-failed.json` and does not fail the run; the success receipt reports
it as `browser_cleanup: "failed"`. The refresh counts only failure files written
during its own run, so a retry into the same directory cannot report an older cause.
Browser commands get 120 seconds, longer than browse-tool's own 20-second connect
and 90-second command limits, so a stalled command reports which step stalled.
Cleanup gets 45 seconds, and the refresh gives the whole capture 10 minutes.

The authenticated `/business-suite` dashboard view shows account-period totals and
per-day averages, source links, delayed follower dates, daily readings and the labeled
historical backfill. `/business-suite?view=posts` shows only the top-12 lifetime snapshot,
including unverified ownership and missing links. It is not a full post inventory.
The existing Overview, Posts, Stories and Audience pages retain API definitions.
Native period reach is read from its source card; it is never calculated by summing
 daily reach. Handle comparisons use complete dated owner exports on `/followers`. Partial browser
observations cannot establish absences and are not imported as complete snapshots.

## Shared counting rules

`analytics-contract.mjs` owns the first shared Instagram and website definitions,
calendar windows, calculations, and operator answers. The dashboard imports it
at build time. The private 630 scorecard uses a byte-identical copy pinned to a
letspepper commit and SHA-256; its verifier rejects edits to that copy.

Instagram daily follows and unfollows are summed only when their respective
period is complete. Net follows needs both complete flows. Typical reach is the
median daily reach, never the sum of unique daily audiences. The seven-day
window follows the Pacific calendar and leaves out two recently completed days;
a stopped collector does not move those dates backward. Native Business Suite
periods remain separate observations, with their source and dates visible.

Website visits are distinct anonymous sessions containing a canonical-host
pageview during seven complete Central-time days. A registration handoff is a
subsequent `registration_link_clicked` event to a LeagueApps program route or
program ID, in the same session and reporting window. Instagram arrivals use
the session's entry referrer or `instagram`/`ig` campaign source. Missing data
stays unavailable; a zero denominator has no rate. These observations do not
identify people or prove registrations, causes, or follower identities.

The existing PostHog dashboard is linked from Audience. Its shared query and the
weekly scorecard use the same definitions. The help drawer explains the date,
source, and counting differences under “The same counting rules in each report.”

Verification: `pnpm social:dashboard:test` includes missing, invalid, conflicting,
zero, calendar, and query-response cases. The browser suite checks the compiled
Worker on desktop and phone, including the shared help drawer. For real-source
parity, `verify-shared-analytics.mjs` accepts an explicit private scorecard module
and a private receipt path. It compares both consumers and independently checks
D1 flow sums and coverage. Supply the existing D1/PostHog read credentials through
1Password environment injection; never put them in a command argument or file.

## LeagueApps registration outcomes

The same cloud Worker also refreshes 630 registration totals daily at **11:15 UTC**
(6:15 a.m. Central during daylight saving time; 5:15 a.m. in winter). Its separate
`REGISTRATIONS_CRON` in `worker/src/registrations.js` never invokes the publisher
or the Instagram collectors. A failed export does not stop either of those jobs.

The job reads the LeagueApps private registration export with the existing
`LeagueApps 630volleyball` credential. It follows the inclusive cursor until an
empty page, even after a short page. It fails closed on incomplete pagination,
invalid participant fields, or provider errors. A run has a 35-page / 45-request
ceiling. If the export grows beyond that ceiling, increase capacity deliberately;
never publish a partial total.

Only aggregate snapshots go to the 630 PostHog project, using event
`630_leagueapps_registration_snapshot`. There are no names, emails, birthdays,
athlete IDs, registration IDs, or raw exports in that event,
KV, logs, or this repository. Raw pages exist only in memory. Each capture gets a
random run ID and disables person-profile processing. Website visit queries use
pageviews and handoff events, so these snapshots do not count as website visits.

Definitions, privacy allowlist, question/answer copy, and the saved SQL table live
in `analytics-contract.mjs`. The private 630 repository pins that file for its
weekly scorecard and native PostHog provisioner. Both use seven complete Central
days based on registration creation time, plus the previous seven days. Status is
current at refresh, not a historical completion time. Non-staff `PLAYER` and
`FREEAGENT` entries count once per registration ID. `SPOT_RESERVED` counts as a
reserved spot; `SPOT_PENDING` and `WAITING_LIST` are separate. Deleted entries,
`VOID`/`REFUND` payment states, and other roles do not count as reserved spots.
The `630-registrations-v2` snapshot keeps that total and splits it into program
bookings (clinics, camps, and tryouts), team/roster setup, season acceptances and
commitments, and unclassified records. `REGISTRATION_FAMILIES` owns the checked
630 program IDs and labels. Classes and camps have type-based fallback groups;
unrecognized club-team programs remain unclassified rather than silently becoming
bookings. When a new season opens, review its program IDs against LeagueApps and
update this one registry; do not classify by a name containing “tryout” or “team”.

Each group and program also counts distinct LeagueApps athlete accounts among
reserved records. IDs stay in memory; only the counts leave the collector. Missing
IDs make that athlete count unavailable while preserving the registration count.
Athletes can appear in more than one group or program and both periods, so those
counts must not be summed or described as new customers. Commitments are records
in the acceptance programs, not proof of full payment.

The summary and program-booking table share deterministic guidance with the
scorecard. Program rows show bookings, athletes, elapsed-session context and
bookings for dates after the reporting window. Program metadata uses its native
calendar labels, not a Central conversion of an Eastern-midnight timestamp. The
action highlights the largest drop in athletes among programs with future dates
or missing dates, breaking ties by relative change, and flags pending bookings.
It asks operators to check capacity and timing; it does not diagnose a cause.
No import method or website/Instagram attribution is inferred. Approved labels
and aggregate program context may be published; raw program names never are.

Both PostHog tables require a complete v2 snapshot for the expected reporting dates,
less than 36 hours old. Missing, failed, or stale snapshots display unavailable,
never zero. Before the daily refresh, yesterday's rolling dates can be out of
date. The table displays its observation time. The on-demand scorecard reads
LeagueApps again, so status changes between refreshes can produce different
counts; compare the same dates and observation times.

The upcoming-clinics table uses `SESSION_COHORT` for girls high-school clinics.
It reads current program dates/times from the public API, then joins all reserved
registrations in memory, including eligible all-session pass holders once per
session. Today’s ended sessions are removed. `SESSION_PACE_HELP` owns the exact
same-weekday, same-time, same-lead-day and Central-clock comparison. Statuses are
current, so this is reconstructed pace, not historical status or attendance.
A missing public API response hides session results without erasing valid weekly
totals. No check-in count is inferred from a booking or payment.

`SESSION_CAPACITIES` starts empty. A verified total must cover pass holders and
specify whether pending athletes occupy places, its check date, and expiry date.
Expired or absent limits show unknown. Pending actions cover current programs,
including older unresolved bookings. Only a strict date/time-shaped make-up-tryout
answer is accepted; arbitrary family form text never leaves memory. Balances are
summed by program/date; no invoice, athlete or registration identifiers leave.
The numeric snapshot independently regenerates all three registration tables,
including pending-payment guidance, before dashboard or email updates can apply.

Required Worker secrets (all already owned by 1Password):

- `LEAGUEAPPS_PRIVATE_KEY`: `LeagueApps 630volleyball/credential`.
- `LEAGUEAPPS_CLIENT_ID`: `LeagueApps 630volleyball/key_id`.
- `LEAGUEAPPS_PUBLIC_API_KEY`: `LeagueApps 630volleyball/public_api_key` for session dates and times.
- `POSTHOG_630_PROJECT_TOKEN`: `PostHog 630volleyball/credential`, the ingestion
  token for project 579364, not its personal API key.

`POST /registrations/run` triggers only this refresh. `GET /registrations/status`
returns the most recent aggregate receipt from KV key
`analytics:630:registrations:status`. Both require `Authorization: Bearer` with the
existing `TRIGGER_KEY` in the header, not the URL. Responses disable caching.
A receipt marked `delivery: accepted` proves ingestion accepted the request;
query the saved PostHog table to verify the values became visible. Missing
credentials or rejected delivery leave an explicit failure receipt. Do not call
`/run` to test analytics: that endpoint publishes social posts.

Deployment uses the existing Social scheduler workflow on merge. No separate
laptop job is required. Validate with the registration tests, the existing social
suites, Wrangler's dry run, the protected live registration endpoint, and the
PostHog query/readback. An explicit manual trigger verifies the collector; it is
not evidence that a future scheduled tick has run.

## Story content ledger

`/story-ledger` keeps captured Story identities after expiry. Its previews use a private
`630-story-archive` R2 bucket through `STORY_ARCHIVE`; only the authenticated dashboard
can serve them. The collector requests `caption`, `media_url` and `thumbnail_url` on the
existing Story list. A video keeps its thumbnail, not its video or audio. Images keep
the source image. Signed CDN addresses are never stored. A missing or failed preview
stays visible as such; the next hourly run retries while the Story is live. Existing
expired Stories cannot acquire a preview from a vanished source.

`story_content` attaches a sourced title, one content kind, an optional named sequence
and slide position, and separately recorded interactive elements to the existing media
ID. Labels are entered by the maintainer; there is no automatic topic, sticker or
sequence inference. `null` elements means not recorded; `[]` means none recorded.
Sticker-specific vote and question results remain unavailable.

The dashboard stays read-only. To identify or correct a Story, keep a JSON file outside
this public repository with `media_id`, `title`, `content_kind`, and `source` (the owner
confirmation or private evidence reference). Optional fields are `sequence_key`,
`slide_position`, and `elements`. `content_kind` is one of:

- `coaching`: the Story teaches or demonstrates volleyball technique or decision-making.
- `player_community`: the Story centers athletes, coaches, staff or club life.
- `tournament`: the Story centers competition coverage or tournament results.
- `promotion`: the Story asks people to attend, register, buy or inquire about an offer.
- `other`: the primary subject fits none of those tests.

Interactive elements are `poll`, `question`, `link`, `mention`, `repost`, `quiz`, or
`countdown`; record only what the source shows. A sequence and position require a
verified relationship, not an inferred gap between publication timestamps.

Run `node scripts/social-publish/label-story.mjs --file <private label.json> --receipt
<new private receipt.json>` to validate. Add `--apply` with the existing silently injected
Cloudflare account-ops credentials to save it. The command accepts only captured 630
Stories and verifies the saved fields by readback. It cannot change previews or metrics.

`story_metric_observations` preserves each hourly reading. The old daily snapshots are
retained and backfilled with their actual observation timestamps; no missing hours are
invented. The ledger shows each metric's last reading and the age at its latest capture.
Content, weekday and posting-time comparisons use paired reach and interaction readings
from the same observation at 22–24 hours after publication. The latest eligible reading
per Story is selected. Missing paired readings are excluded; zero reach has no interaction
rate. The rate is interactions per 100 reached accounts, not a fraction of unique people.
Medians and sample sizes are descriptive; small groups do not establish a winning time
or content type. The comparison includes up to the latest 1,000 eligible Stories and
says when truncated. The identity list is paginated, 25 per page.

Publication-date filters, weekday and four-hour posting bins use `America/Chicago`,
including daylight-saving changes. These do not change the Pacific source-day rules for
account metrics. Source metrics and native period reach retain their existing meanings.
Raw content, labels, screenshots and source receipts remain private.
