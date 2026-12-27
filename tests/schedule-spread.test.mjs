import test from 'node:test';
import assert from 'node:assert/strict';

import {
  getJstParts,
  pickDailySlotPlan,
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
