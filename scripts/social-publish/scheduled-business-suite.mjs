#!/usr/bin/env node
/**
 * Unattended daily Business Suite refresh. launchd calls this every 30 minutes
 * (dotfiles: com.nino.instagram-refresh); it captures once a day, after 9 a.m. Chicago.
 *
 *   scheduled-business-suite.mjs --tracker <tracker.json> --state <directory>
 *
 * It owns what refresh-business-suite.mjs leaves to its caller: whether a refresh is due,
 * which report to start from, a fresh evidence folder, and the private tracker's pointers.
 * A missing drive costs nothing and is checked again on the next call. A failed capture is
 * tried at most four times for each source day, further apart each time. Meta publishes a day's
 * follower numbers page by page over some hours, and the capture refuses a half-published day
 * (seen 2026-12-04: agreed at 9 a.m., disagreed at 11), so quick retries would all fail alike.
 *
 * <state>/last-success is touched whenever the data is as current as it should be, even when
 * there was nothing to do. Operator's job alert watches that file and emails when it goes stale.
 * Every line this prints for people starts with "[time]"; the alert quotes the last one.
 */
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { validateReport } from './business-suite-report.mjs'

/** Hours to wait after the first, second and third failure. */
export const RETRY_HOURS = [1, 2, 4]
export const MAX_ATTEMPTS = RETRY_HOURS.length + 1
const REFRESH_TIMEOUT_MS = 15 * 60 * 1000
const RECHECK_DAYS = 14
const refreshScript = fileURLToPath(new URL('./refresh-business-suite.mjs', import.meta.url))

const addDays = (day, n) => new Date(Date.parse(day + 'T12:00:00Z') + n * 86400000).toISOString().slice(0, 10)
const chicago = now => {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Chicago', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23',
  }).formatToParts(now).map(p => [p.type, p.value]))
  return { day: `${parts.year}-${parts.month}-${parts.day}`, hour: Number(parts.hour) }
}

/** The last source day that should be stored by now: yesterday from 9 a.m. Chicago, the day before until then. */
export function expectedThrough(now) {
  const { day, hour } = chicago(now)
  return addDays(day, hour >= 9 ? -1 : -2)
}

/** The tracker's record of a verified refresh. Every value comes from the runner's receipt or its report. */
export function successRecord({ receipt, report, out }) {
  const followDays = report.daily.filter(r => r.metric === 'follows').map(r => r.day)
  const start = addDays(report.through_day, 1 - RECHECK_DAYS)
  const has = new Set(report.daily.map(r => r.day + '/' + r.metric))
  const delayed = {}
  for (let day = start; day <= report.through_day; day = addDays(day, 1)) {
    const missing = ['follows', 'unfollows'].filter(metric => !has.has(day + '/' + metric))
    if (missing.length) delayed[day] = missing
  }
  return {
    ...receipt,
    report_path: join(out, 'report.json'),
    db_sync_receipt: join(out, 'db-sync-receipt.json'),
    source_evidence_dir: out,
    destination: 'Cloudflare D1 social-insights',
    latest_numeric_follower_day: followDays.sort().at(-1) ?? null,
    delayed_fields: delayed,
    current_followers: report.current_followers,
    rechecked_source_days: { start, end: report.through_day, timezone: 'America/Los_Angeles' },
  }
}

const readJson = file => JSON.parse(readFileSync(file, 'utf8'))
/** Replace a private JSON file in one step, so an unplugged drive cannot leave half a tracker. */
function writePrivate(file, value) {
  const text = JSON.stringify(value, null, 2) + '\n', next = file + '.next'
  writeFileSync(next, text, { mode: 0o600 })
  chmodSync(next, 0o600)
  renameSync(next, file)
  if (readFileSync(file, 'utf8') !== text) throw Error('Saved file did not read back: ' + file)
}

function runRefresh({ out, previous }) {
  // Nobody asked for a window, so start the shared browser without one. A running browser is adopted as it is.
  const browser = spawnSync('browse-start', ['--headless'], { encoding: 'utf8', timeout: 120000 })
  if (browser.status !== 0) throw Error('browse-start failed: ' + (browser.error?.message ?? browser.stderr.trim().slice(-500)))
  const r = spawnSync(process.execPath, [refreshScript, '--out', out, '--previous', previous], {
    encoding: 'utf8', timeout: REFRESH_TIMEOUT_MS, stdio: ['ignore', 'inherit', 'inherit'],
    env: { ...process.env, BROWSE_SESSION: process.env.BROWSE_SESSION ?? 'instagram-refresh-' + basename(out) },
  })
  if (r.status === 0) return
  const file = join(out, 'db-sync-failed.json')
  const failure = existsSync(file) ? readJson(file) : null
  throw Error(failure?.capture_error ?? failure?.message ?? r.error?.message ?? `refresh exited ${r.status ?? r.signal}`)
}

/** One scheduled call. Returns 'current', 'refreshed', 'waiting' (no drive), 'held' or 'failed'. */
export function scheduledRefresh({ trackerPath, stateDir, now = new Date(), clock = () => new Date(), refresh = runRefresh, log = console.log }) {
  const say = text => log(`[${clock().toISOString()}] ${String(text).replace(/\s+/g, ' ').slice(0, 400)}`)
  const stateFile = join(stateDir, 'state.json'), expected = expectedThrough(now)
  mkdirSync(stateDir, { recursive: true, mode: 0o700 })
  const state = existsSync(stateFile) ? readJson(stateFile) : {}
  const good = () => writeFileSync(join(stateDir, 'last-success'), now.toISOString() + '\n')

  const tracker = existsSync(trackerPath) ? readJson(trackerPath) : null
  // The local copy answers "is today done?" while the drive is unplugged.
  const through = [state.through_day, tracker?.last_successful_sync?.through_day].filter(Boolean).sort().at(-1)
  if (through >= expected) {
    if (state.through_day !== through) writePrivate(stateFile, { through_day: through })
    good()
    return 'current'
  }
  if (!tracker) {
    say(`waiting: ${trackerPath} is not there. Connect the drive; data is stored through ${through ?? 'an unknown day'}, expected ${expected}.`)
    return 'waiting'
  }
  const failures = state.failures?.expected === expected ? state.failures : { expected, count: 0 }
  if (failures.count >= MAX_ATTEMPTS) {
    say(`held: ${failures.count} failed attempts for ${expected}; no more until the next source day. Last error: ${failures.error}`)
    return 'held'
  }
  const retryAt = failures.count ? Date.parse(failures.last_at) + RETRY_HOURS[failures.count - 1] * 3600000 : 0
  if (now.getTime() < retryAt) {
    say(`held: attempt ${failures.count + 1} of ${MAX_ATTEMPTS} for ${expected} is due after ${new Date(retryAt).toISOString()}. Last error: ${failures.error}`)
    return 'held'
  }

  const previous = tracker.unified_tracking.current_report
  const stamp = now.toISOString().slice(11, 19).replaceAll(':', '')
  const out = join(dirname(trackerPath), 'evidence', chicago(now).day, `launchd-${stamp}Z`)
  try {
    validateReport(readJson(previous))
    mkdirSync(dirname(out), { recursive: true })
    mkdirSync(out, { mode: 0o700 }) // throws if it exists: evidence is never overwritten
    say(`refreshing through ${expected} from ${previous}`)
    refresh({ out, previous })
    const receipt = readJson(join(out, 'db-sync-receipt.json')), report = validateReport(readJson(join(out, 'report.json')))
    if (receipt.status !== 'success' || receipt.report_readback !== true || receipt.report_captured_at !== report.captured_at) throw Error('The sync receipt does not confirm this report')
    if (report.through_day < expected) throw Error(`The report stops at ${report.through_day}, expected ${expected}`)
    const record = successRecord({ receipt, report, out })
    // Read again: the capture takes minutes and the tracker is a shared file.
    const latest = readJson(trackerPath)
    writePrivate(trackerPath, {
      ...latest, last_sync: record, last_successful_sync: record,
      unified_tracking: { ...latest.unified_tracking, current_report: record.report_path, import_receipt: record.db_sync_receipt, checked_at: receipt.completed_at },
    })
    writePrivate(stateFile, { through_day: report.through_day })
    good()
    say(`ok: stored through ${report.through_day}; ${receipt.daily_values_verified} daily values verified; ${report.current_followers} followers; tab cleanup ${receipt.browser_cleanup}`)
    return 'refreshed'
  } catch (error) {
    const count = failures.count + 1
    // Local state first: the drive may be what failed, and the attempt must still count.
    writePrivate(stateFile, { ...state, failures: { expected, count, last_at: clock().toISOString(), error: String(error.message).slice(0, 1000) } })
    say(`FAILED attempt ${count} of ${MAX_ATTEMPTS} for ${expected}: ${error.message}`)
    try {
      const latest = readJson(trackerPath)
      const record = {
        status: 'failed', attempted_at: now.toISOString(), error: String(error.message).slice(0, 1000),
        report_path: latest.unified_tracking.current_report, previous_report_preserved: true,
        source_evidence_dir: out, destination: 'Cloudflare D1 social-insights', sheet_written: false,
      }
      writePrivate(trackerPath, { ...latest, last_sync: record, previous_failed_sync: record })
    } catch (trackerError) {
      say(`FAILED attempt ${count} of ${MAX_ATTEMPTS} for ${expected}: ${error.message} (the tracker could not record it: ${trackerError.message})`)
    }
    return 'failed'
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const option = name => { const i = process.argv.indexOf(name); return i < 0 ? undefined : process.argv[i + 1] }
  const trackerPath = option('--tracker'), stateDir = option('--state')
  if (!trackerPath || !stateDir) {
    console.error('usage: scheduled-business-suite.mjs --tracker <tracker.json> --state <directory>')
    process.exit(2)
  }
  try {
    const result = scheduledRefresh({ trackerPath: resolve(trackerPath), stateDir: resolve(stateDir) })
    process.exitCode = result === 'failed' || result === 'held' ? 1 : 0
  } catch (error) {
    // Not a capture failure: an unreadable tracker or state file. Say so in the form the alert quotes.
    console.log(`[${new Date().toISOString()}] FAILED before starting: ${error.message}`)
    process.exitCode = 1
  }
}
