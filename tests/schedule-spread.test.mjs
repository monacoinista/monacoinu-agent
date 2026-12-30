import test from 'node:test';
import assert from 'node:assert/strict';

import {
  getJstParts,
  parseCronScheduleJstHour,
  pickDailySlotPlan,
  shouldRunDailyQuotaNow,
  shouldRunScheduledNow,
} from '../src/schedule-spread.mjs';

test('getJstParts converts UTC timestamps into JST date and hour accurately', () => {
  // 2026-12-26T21:17:00Z -> 2026-12-27 06:17 JST
  assert.deepEqual(getJstParts(new Date('2026-12-26T21:17:00.000Z')), {
    dateCompact: '20261227',
    hour: 6,
  });
  // 2026-12-27T07:17:00Z -> 2026-12-27 16:17 JST
  assert.deepEqual(getJstParts(new Date('2026-12-27T07:17:00.000Z')), {
    dateCompact: '20261227',
    hour: 16,
  });
});

test('pickDailySlotPlan is deterministic per repo/date/slot and spreads across different forks', () => {
  const a1 = pickDailySlotPlan({ seed: 'alice/monacoinu-agent', jstDate: '20261227', slot: 'am', jitterMaxMinutes: 15 });
  const a2 = pickDailySlotPlan({ seed: 'alice/monacoinu-agent', jstDate: '20261227', slot: 'am', jitterMaxMinutes: 15 });
  assert.deepEqual(a1, a2);
  assert.ok([6, 7, 8].includes(a1.targetHour));
  assert.ok(a1.jitterMinutes >= 0 && a1.jitterMinutes <= 15);

  const uniqueHours = new Set();
  for (let i = 0; i < 30; i++) {
    const p = pickDailySlotPlan({ seed: `user${i}/fork`, jstDate: '20261227', slot: 'pm', jitterMaxMinutes: 15 });
    assert.ok([12, 13, 14, 15, 16].includes(p.targetHour));
    uniqueHours.add(p.targetHour);
  }
  assert.ok(uniqueHours.size >= 3);
});

test('shouldRunScheduledNow enforces window, target hour, catch-up at final hour, and already-posted guard', () => {
  const seed = 'test/repo';
  const amPlan = pickDailySlotPlan({ seed, jstDate: '20261227', slot: 'am', jitterMaxMinutes: 10 });

  // Outside window (e.g. 10:17 JST = 01:17 UTC)
  const outside = shouldRunScheduledNow({
    seed,
    now: new Date('2026-12-27T01:17:00.000Z'),
  });
  assert.equal(outside.shouldRun, false);
  assert.equal(outside.reason, 'outside_window');

  // Matching target hour runs
  const targetUtcHour = (amPlan.targetHour + 24 - 9) % 24;
  const targetDay = amPlan.targetHour < 9 ? '2026-12-26' : '2026-12-27';
  const matched = shouldRunScheduledNow({
    seed,
    now: new Date(`${targetDay}T${String(targetUtcHour).padStart(2, '0')}:17:00.000Z`),
    jitterMaxMinutes: 10,
  });
  assert.equal(matched.shouldRun, true);
  assert.equal(matched.slot, 'am');
  assert.equal(matched.reason, 'matched_target_hour');

  // Already posted today skips even on target hour
  const dup = shouldRunScheduledNow({
    seed,
    now: new Date(`${targetDay}T${String(targetUtcHour).padStart(2, '0')}:17:00.000Z`),
    postedSlots: ['am'],
  });
  assert.equal(dup.shouldRun, false);
  assert.equal(dup.reason, 'slot_already_posted_today');

  // Final hour of PM window (16:17 JST = 07:17 UTC) catches up if target was earlier and not posted yet
  const catchup = shouldRunScheduledNow({
    seed: 'force-early',
    now: new Date('2026-12-27T07:17:00.000Z'),
    pmHours: [12, 13, 14, 15, 16],
    postedSlots: [],
  });
  assert.equal(catchup.shouldRun, true);
  assert.equal(catchup.slot, 'pm');

  // Fixed target hours override auto-spread (e.g. 06:xx JST and 15:xx JST)
  const fixedAmOk = shouldRunScheduledNow({
    seed,
    now: new Date('2026-12-26T21:17:00.000Z'), // 06:17 JST
    amTargetHour: 6,
    pmTargetHour: 15,
    jitterMaxMinutes: 0,
  });
  assert.equal(fixedAmOk.shouldRun, true);
  assert.equal(fixedAmOk.reason, 'matched_fixed_hour');
  assert.equal(fixedAmOk.slot, 'am');

  const fixedAmSkip = shouldRunScheduledNow({
    seed,
    now: new Date('2026-12-26T22:17:00.000Z'), // 07:17 JST
    amTargetHour: 6,
    pmTargetHour: 15,
  });
  assert.equal(fixedAmSkip.shouldRun, false);
  assert.equal(fixedAmSkip.reason, 'not_fixed_hour');

  const fixedPmOk = shouldRunScheduledNow({
    seed,
    now: new Date('2026-12-27T06:17:00.000Z'), // 15:17 JST
    amTargetHour: 6,
    pmTargetHour: 15,
    jitterMaxMinutes: 0,
  });
  assert.equal(fixedPmOk.shouldRun, true);
  assert.equal(fixedPmOk.reason, 'matched_fixed_hour');
  assert.equal(fixedPmOk.slot, 'pm');
});

test('parseCronScheduleJstHour converts UTC cron hours to JST hours', () => {
  assert.deepEqual(parseCronScheduleJstHour('17 21 * * *'), { utcHour: 21, jstHour: 6 });
  assert.deepEqual(parseCronScheduleJstHour('17 6 * * *'), { utcHour: 6, jstHour: 15 });
  assert.equal(parseCronScheduleJstHour(''), null);
  assert.equal(parseCronScheduleJstHour('17 * * * *'), null);
  assert.equal(parseCronScheduleJstHour('bad cron'), null);
});

test('shouldRunScheduledNow uses EVENT_SCHEDULE when GitHub Actions delays cron execution', () => {
  const seed = 'test/repo';

  // AM 06:17 cron delayed to 10:06 JST (01:06 UTC) still runs as am with 0 jitter
  const delayedAm = shouldRunScheduledNow({
    seed,
    now: new Date('2026-12-28T01:06:00.000Z'), // 10:06 JST
    eventSchedule: '17 21 * * *',
    amTargetHour: 6,
    pmTargetHour: 15,
    jitterMaxMinutes: 15,
  });
  assert.equal(delayedAm.shouldRun, true);
  assert.equal(delayedAm.slot, 'am');
  assert.equal(delayedAm.reason, 'matched_fixed_hour');
  assert.equal(delayedAm.scheduledHour, 6);
  assert.equal(delayedAm.jstHour, 10);
  assert.equal(delayedAm.delayed, true);
  assert.equal(delayedAm.jitterMinutes, 0);

  // Already posted guard still prevents duplicate execution on delayed crons
  const delayedAmDup = shouldRunScheduledNow({
    seed,
    now: new Date('2026-12-28T01:06:00.000Z'),
    eventSchedule: '17 21 * * *',
    amTargetHour: 6,
    pmTargetHour: 15,
    postedSlots: ['am'],
  });
  assert.equal(delayedAmDup.shouldRun, false);
  assert.equal(delayedAmDup.reason, 'slot_already_posted_today');

  // PM 15:17 cron delayed to 20:39 JST (11:39 UTC) still runs as pm with 0 jitter
  const delayedPm = shouldRunScheduledNow({
    seed,
    now: new Date('2026-12-28T11:39:00.000Z'), // 20:39 JST
    eventSchedule: '17 6 * * *',
    amTargetHour: 6,
    pmTargetHour: 15,
    jitterMaxMinutes: 15,
  });
  assert.equal(delayedPm.shouldRun, true);
  assert.equal(delayedPm.slot, 'pm');
  assert.equal(delayedPm.delayed, true);
  assert.equal(delayedPm.jitterMinutes, 0);

  // PM 16:17 cron delayed past midnight to 01:38 JST skips to avoid consuming next day's pm slot
  const pastMidnight = shouldRunScheduledNow({
    seed,
    now: new Date('2026-12-28T16:38:00.000Z'), // 2026-12-29 01:38 JST
    eventSchedule: '17 7 * * *',
    amTargetHour: 6,
    pmTargetHour: 15,
  });
  assert.equal(pastMidnight.shouldRun, false);
  assert.equal(pastMidnight.reason, 'delayed_past_midnight');
});

test('shouldRunDailyQuotaNow runs up to dailyPostLimit regardless of hour with min interval guard', () => {
  // First post of the day at any hour (e.g. 01:38 JST) runs as am with 0 jitter
  const first = shouldRunDailyQuotaNow({
    now: new Date('2026-12-28T16:38:00.000Z'),
    postedSlots: [],
    posts: [],
    dailyPostLimit: 2,
    minIntervalHours: 4,
  });
  assert.equal(first.shouldRun, true);
  assert.equal(first.slot, 'am');
  assert.equal(first.reason, 'daily_quota_ready');
  assert.equal(first.jitterMinutes, 0);

  // Follow-up cron 1.2h later skips to prevent back-to-back double posting
  const tooSoon = shouldRunDailyQuotaNow({
    now: new Date('2026-12-28T17:49:00.000Z'),
    postedSlots: ['am'],
    posts: [{ slot: 'am', at: '2026-12-28T16:38:00.000Z' }],
    dailyPostLimit: 2,
    minIntervalHours: 4,
  });
  assert.equal(tooSoon.shouldRun, false);
  assert.equal(tooSoon.reason, 'min_interval_not_elapsed');

  // Cron 8.5h later runs as pm
  const second = shouldRunDailyQuotaNow({
    now: new Date('2026-12-29T01:06:00.000Z'),
    postedSlots: ['am'],
    posts: [{ slot: 'am', at: '2026-12-28T16:38:00.000Z' }],
    dailyPostLimit: 2,
    minIntervalHours: 4,
  });
  assert.equal(second.shouldRun, true);
  assert.equal(second.slot, 'pm');
  assert.equal(second.reason, 'daily_quota_ready');

  // Once 2 posts are done, all remaining crons skip
  const done = shouldRunDailyQuotaNow({
    now: new Date('2026-12-29T11:39:00.000Z'),
    postedSlots: ['am', 'pm'],
    posts: [
      { slot: 'am', at: '2026-12-28T16:38:00.000Z' },
      { slot: 'pm', at: '2026-12-29T01:06:00.000Z' },
    ],
    dailyPostLimit: 2,
    minIntervalHours: 4,
  });
  assert.equal(done.shouldRun, false);
  assert.equal(done.reason, 'daily_limit_reached');
});

test('shouldRunDailyQuotaNow supports up to 4 posts/day with unique slot labels and auto 2h interval', () => {
  const s1 = shouldRunDailyQuotaNow({
    now: new Date('2026-12-30T01:00:00.000Z'),
    postedSlots: [],
    posts: [],
    dailyPostLimit: 4,
  });
  assert.equal(s1.shouldRun, true);
  assert.equal(s1.slot, 'am');
  assert.equal(s1.minIntervalHours, 2);

  const s2 = shouldRunDailyQuotaNow({
    now: new Date('2026-12-30T03:05:00.000Z'),
    postedSlots: ['am'],
    posts: [{ slot: 'am', at: '2026-12-30T01:00:00.000Z' }],
    dailyPostLimit: 4,
  });
  assert.equal(s2.shouldRun, true);
  assert.equal(s2.slot, 'pm');

  const s3 = shouldRunDailyQuotaNow({
    now: new Date('2026-12-30T05:10:00.000Z'),
    postedSlots: ['am', 'pm'],
    posts: [
      { slot: 'am', at: '2026-12-30T01:00:00.000Z' },
      { slot: 'pm', at: '2026-12-30T03:05:00.000Z' },
    ],
    dailyPostLimit: 4,
  });
  assert.equal(s3.shouldRun, true);
  assert.equal(s3.slot, 's3');

  const s4 = shouldRunDailyQuotaNow({
    now: new Date('2026-12-30T07:15:00.000Z'),
    postedSlots: ['am', 'pm', 's3'],
    posts: [
      { slot: 'am', at: '2026-12-30T01:00:00.000Z' },
      { slot: 'pm', at: '2026-12-30T03:05:00.000Z' },
      { slot: 's3', at: '2026-12-30T05:10:00.000Z' },
    ],
    dailyPostLimit: 4,
  });
  assert.equal(s4.shouldRun, true);
  assert.equal(s4.slot, 's4');

  const limitHit = shouldRunDailyQuotaNow({
    now: new Date('2026-12-30T10:00:00.000Z'),
    postedSlots: ['am', 'pm', 's3', 's4'],
    posts: [
      { slot: 'am', at: '2026-12-30T01:00:00.000Z' },
      { slot: 'pm', at: '2026-12-30T03:05:00.000Z' },
      { slot: 's3', at: '2026-12-30T05:10:00.000Z' },
      { slot: 's4', at: '2026-12-30T07:15:00.000Z' },
    ],
    dailyPostLimit: 4,
  });
  assert.equal(limitHit.shouldRun, false);
  assert.equal(limitHit.reason, 'daily_limit_reached');
});
