import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { IG_ID, closedMonths, verifyCarriedForward } from '../business-suite-report.mjs'
import { MAX_ATTEMPTS, expectedThrough, scheduledRefresh } from '../scheduled-business-suite.mjs'

// Every value here is invented. Real reports stay in private storage.
const at = '2026-10-03T14:00:00.000Z'
const source_url = 'https://business.facebook.com/latest/insights/results'
const daily = (day, metric, value) => ({ day, metric, value, observed_at: at, source_url })
const metrics = { instagram_views: 1, facebook_crosspost_views: 1, unique_reach: 1, content_interactions: 1, profile_visits: 1, link_clicks: 1, follows: 1, unfollows: 1 }
const period = (start, end, days) => ({ start, end, days, observed_at: at, source_url, audience_url: source_url, metrics, reach_rounded: false, follower_through: end })
const report = through => ({
  version: 1, account: '630', instagram_id: IG_ID, captured_at: through + 'T20:00:00.000Z', through_day: through, current_followers: 100, followers_observed_at: at,
  daily: [daily('2026-09-01', 'reach', 5), daily(through, 'reach', 7), daily('2026-10-01', 'follows', 2), daily('2026-10-01', 'unfollows', 1)].filter((r, i, all) => all.findIndex(q => q.day === r.day && q.metric === r.metric) === i),
  periods: [period('2026-09-01', '2026-09-30', 30)],
  snapshot: { start: '2026-09-01', end: through, scope: 'invented', observed_at: at, posts: Array.from({ length: 12 }, (_, i) => ({ identity_key: 'p' + i, rank: i + 1, published_day: '2026-09-02', caption: 'invented', format: 'Post', permalink: null, metric_observed_at: {}, retained_metrics: [], ownership: 'account shown', metrics: { views: 20 - i }, observed_at: at, source_url })) },
  weekly_backfill: [], individual_tracking: 'waiting_for_owner_exports',
})

const morning = new Date('2026-10-05T14:10:00.000Z') // 9:10 a.m. in Chicago
function setup(t, { through = '2026-10-03' } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'bs-scheduled-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const drive = join(root, 'drive'), stateDir = join(root, 'state'), trackerPath = join(drive, 'tracker.json'), previous = join(drive, 'previous.json')
  mkdirSync(drive)
  writeFileSync(previous, JSON.stringify(report(through)))
  writeFileSync(trackerPath, JSON.stringify({ notes: 'kept', last_successful_sync: { through_day: through }, unified_tracking: { current_report: previous, validated_report: 'kept' } }))
  const lines = [], calls = []
  const succeed = ({ out, previous: from }) => {
    calls.push({ out, from })
    const next = report('2026-10-04')
    writeFileSync(join(out, 'report.json'), JSON.stringify(next))
    writeFileSync(join(out, 'db-sync-receipt.json'), JSON.stringify({ status: 'success', completed_at: at, through_day: next.through_day, report_captured_at: next.captured_at, report_readback: true, daily_values_verified: next.daily.length, browser_cleanup: 'ok' }))
  }
  return {
    root, drive, stateDir, trackerPath, previous, lines, calls, succeed,
    tracker: () => JSON.parse(readFileSync(trackerPath, 'utf8')),
    good: () => existsSync(join(stateDir, 'last-success')),
    call: (refresh = succeed, now = morning) => scheduledRefresh({ trackerPath, stateDir, now, clock: () => now, refresh, log: line => lines.push(line) }),
  }
}

test('a day is due from 9 a.m. Chicago, in summer and winter, and not during the night', () => {
  assert.equal(expectedThrough(new Date('2026-10-05T13:59:00Z')), '2026-10-03')
  assert.equal(expectedThrough(new Date('2026-10-05T14:00:00Z')), '2026-10-04')
  assert.equal(expectedThrough(new Date('2026-12-05T14:59:00Z')), '2026-12-03')
  assert.equal(expectedThrough(new Date('2026-12-05T15:00:00Z')), '2026-12-04')
  // Between midnight and 2 a.m. Chicago the source day is still the evening before; a missed day must stay missed.
  assert.equal(expectedThrough(new Date('2026-10-05T04:30:00Z')), '2026-10-03')
  assert.equal(expectedThrough(new Date('2026-10-05T05:30:00Z')), '2026-10-03')
})

test('a due refresh starts from the tracked report and moves the pointers', t => {
  const s = setup(t)
  assert.equal(s.call(), 'refreshed')
  assert.equal(s.calls[0].from, s.previous)
  const tracker = s.tracker()
  assert.equal(tracker.unified_tracking.current_report, join(s.calls[0].out, 'report.json'))
  assert.equal(tracker.last_successful_sync.through_day, '2026-10-04')
  assert.equal(tracker.last_successful_sync.latest_numeric_follower_day, '2026-10-01')
  assert.deepEqual(tracker.last_successful_sync.delayed_fields['2026-10-04'], ['follows', 'unfollows'])
  assert.equal(tracker.last_successful_sync.delayed_fields['2026-10-01'], undefined)
  assert.equal(tracker.notes, 'kept')
  assert.equal(tracker.unified_tracking.validated_report, 'kept')
  assert.equal(statSync(s.trackerPath).mode & 0o777, 0o600)
  assert.ok(s.good())
  assert.equal(s.call(), 'current', 'the same day is not captured twice')
  assert.equal(s.calls.length, 1)
})

test('a missing drive is not a good run, and a finished day stays finished without it', t => {
  const s = setup(t)
  rmSync(s.trackerPath)
  assert.equal(s.call(), 'waiting')
  assert.equal(s.good(), false)
  assert.match(s.lines.at(-1), /^\[2026-10-05T14:10:00\.000Z\] waiting: .*Connect the drive/)

  const done = setup(t)
  done.call()
  rmSync(done.drive, { recursive: true })
  assert.equal(done.call(), 'current')
})

test('a failed capture keeps the report pointer and stops after the attempt limit', t => {
  const s = setup(t)
  let attempts = 0
  const fail = () => { attempts++; throw Error('Expected six\nResults charts') }
  const tried = []
  for (let half = 0; half <= 28; half++) if (s.call(fail, new Date(morning.getTime() + half * 1800000)) === 'failed') tried.push(half / 2)
  assert.deepEqual(tried, [0, 1, 3, 7], 'hours after the first attempt, with a call every 30 minutes')
  assert.equal(attempts, MAX_ATTEMPTS)
  assert.match(s.lines.at(-1), /^\[.*held: 4 failed attempts.*Expected six Results charts$/)
  const tracker = s.tracker()
  assert.equal(tracker.unified_tracking.current_report, s.previous)
  assert.equal(tracker.last_successful_sync.through_day, '2026-10-03')
  assert.equal(tracker.last_sync.status, 'failed')
  assert.equal(s.good(), false)
  assert.equal(s.call(({ out, previous }) => { s.succeed({ out, previous }); const r = report('2026-10-05'); writeFileSync(join(out, 'report.json'), JSON.stringify(r)); writeFileSync(join(out, 'db-sync-receipt.json'), JSON.stringify({ status: 'success', completed_at: at, report_captured_at: r.captured_at, report_readback: true })) }, new Date('2026-10-06T14:10:00Z')), 'refreshed', 'the next source day gets fresh attempts')
})

test('a refresh without a matching database receipt is a failure', t => {
  for (const bad of [{ report_readback: false }, { status: 'failed' }, { report_captured_at: at }]) {
    const s = setup(t)
    assert.equal(s.call(args => {
      s.succeed(args)
      const file = join(args.out, 'db-sync-receipt.json')
      writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), ...bad }))
    }), 'failed')
    assert.equal(s.tracker().unified_tracking.current_report, s.previous)
    assert.equal(s.good(), false)
  }
})

test('a drive pulled out mid-capture still counts the attempt', t => {
  const s = setup(t)
  assert.equal(s.call(() => { rmSync(s.drive, { recursive: true }); throw Error('drive went away') }), 'failed')
  assert.equal(JSON.parse(readFileSync(join(s.stateDir, 'state.json'), 'utf8')).failures.count, 1)
  assert.match(s.lines.at(-1), /drive went away \(the tracker could not record it/)
})

test('a new report may revise only its recheck window', () => {
  const previous = report('2026-10-03'), next = () => structuredClone({ ...previous, through_day: '2026-10-04' })
  verifyCarriedForward(next(), previous)
  const recent = next(); recent.daily.find(r => r.day === '2026-10-01').value = 99
  verifyCarriedForward(recent, previous)
  const old = next(); old.daily.find(r => r.day === '2026-09-01').value = 99
  assert.throws(() => verifyCarriedForward(old, previous), /2026-09-01\/reach/)
  const lost = next(); lost.daily = lost.daily.filter(r => r.day !== '2026-10-01')
  assert.throws(() => verifyCarriedForward(lost, previous), /2026-10-01/)
  const month = next(); month.periods = []
  assert.throws(() => verifyCarriedForward(month, previous), /Finished month missing or incomplete: 2026-09-01/)
  const revised = next(); revised.periods[0].metrics.unique_reach = 99
  assert.throws(() => verifyCarriedForward(revised, previous), /Finished month changed: 2026-09-01/)
  const weekly = next(); weekly.weekly_backfill = [{ start: '2026-09-01' }]
  assert.throws(() => verifyCarriedForward(weekly, previous), /Weekly backfill/)
})

test('a month cut short by a missed run on the 1st is read again, not kept', () => {
  const september = period('2026-09-01', '2026-09-30', 30), short = period('2026-10-01', '2026-10-30', 30), full = period('2026-10-01', '2026-10-31', 31)
  assert.deepEqual(closedMonths([september, short], '2026-11-01').map(m => [m.start, m.end, m.settled]), [['2026-09-01', '2026-09-30', true], ['2026-10-01', '2026-10-31', false]])
  assert.equal(closedMonths([], '2027-03-01').at(-1).end, '2027-02-28')
  const previous = { ...report('2026-10-30'), periods: [september, short] }, next = periods => ({ ...structuredClone(previous), through_day: '2026-11-01', periods })
  verifyCarriedForward(next([september, full]), previous)
  // Read on the 1st, before Meta had the 31st's followers: accepted, and open to correction until it has them.
  const waiting = { ...full, follower_through: '2026-10-30' }
  assert.equal(closedMonths([september, waiting], '2026-11-01').at(-1).settled, false)
  verifyCarriedForward(next([september, waiting]), previous)
  verifyCarriedForward(next([september, full]), next([september, waiting]))
  assert.throws(() => verifyCarriedForward(next([september, waiting]), next([september, full])), /Finished month changed: 2026-10-01/)
  assert.throws(() => verifyCarriedForward(next([september, short]), previous), /Finished month missing or incomplete: 2026-10-01/)
})
