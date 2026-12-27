import crypto from 'node:crypto';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadDailyState, countDailyPosts } from './state.mjs';

export const DEFAULT_AM_HOURS = Object.freeze([6, 7, 8]);
export const DEFAULT_PM_HOURS = Object.freeze([12, 13, 14, 15, 16]);
export const DEFAULT_JITTER_MAX_MIN = 15;

export function getJstParts(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Tokyo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    hour12: false,
  }).formatToParts(date);
  const map = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  const rawHour = Number.parseInt(map.hour, 10);
  const hour = rawHour === 24 ? 0 : rawHour;
  return {
    dateCompact: `${map.year}${map.month}${map.day}`,
    hour,
  };
}

export function pickDailySlotPlan({
  seed = 'default',
  jstDate = '',
  slot = 'am',
  amHours = DEFAULT_AM_HOURS,
  pmHours = DEFAULT_PM_HOURS,
  jitterMaxMinutes = DEFAULT_JITTER_MAX_MIN,
} = {}) {
  const hours = slot === 'pm' ? pmHours : amHours;
  const maxJitter = Math.max(0, Math.min(30, Number.parseInt(String(jitterMaxMinutes ?? 0), 10) || 0));
  const digest = crypto
    .createHash('sha256')
    .update(`${String(seed || 'default')}|${String(jstDate || '')}|${slot}`, 'utf8')
    .digest();
  const targetHour = hours[digest[0] % hours.length];
  const jitterMinutes = maxJitter > 0 ? digest[1] % (maxJitter + 1) : 0;
  return { targetHour, jitterMinutes };
}

export function shouldRunScheduledNow({
  seed = 'default',
  now = new Date(),
  postedSlots = [],
  amHours = DEFAULT_AM_HOURS,
  pmHours = DEFAULT_PM_HOURS,
  amTargetHour = null,
  pmTargetHour = null,
  jitterMaxMinutes = DEFAULT_JITTER_MAX_MIN,
  disableSpread = false,
} = {}) {
  const { dateCompact, hour } = getJstParts(now);
  let slot = '';
  let hours = [];
  if (amHours.includes(hour)) {
    slot = 'am';
    hours = amHours;
  } else if (pmHours.includes(hour)) {
    slot = 'pm';
    hours = pmHours;
  } else {
    return {
      shouldRun: false,
      slot: '',
      reason: 'outside_window',
      jstDate: dateCompact,
      jstHour: hour,
      targetHour: null,
      jitterMinutes: 0,
    };
  }

  if (Array.isArray(postedSlots) && postedSlots.includes(slot)) {
    return {
      shouldRun: false,
      slot,
      reason: 'slot_already_posted_today',
      jstDate: dateCompact,
      jstHour: hour,
      targetHour: null,
      jitterMinutes: 0,
    };
  }

  if (disableSpread) {
    return {
      shouldRun: true,
      slot,
      reason: 'spread_disabled',
      jstDate: dateCompact,
      jstHour: hour,
      targetHour: hour,
      jitterMinutes: 0,
    };
  }

  const fixedHour = slot === 'pm' ? pmTargetHour : amTargetHour;
  if (Number.isInteger(fixedHour) && hours.includes(fixedHour)) {
    const finalHour = Math.max(...hours);
    const maxJitter = Math.max(0, Math.min(30, Number.parseInt(String(jitterMaxMinutes ?? 0), 10) || 0));
    const plan = pickDailySlotPlan({ seed, jstDate: dateCompact, slot, amHours, pmHours, jitterMaxMinutes: maxJitter });
    if (hour === fixedHour) {
      return {
        shouldRun: true,
        slot,
        reason: 'matched_fixed_hour',
        jstDate: dateCompact,
        jstHour: hour,
        targetHour: fixedHour,
        jitterMinutes: plan.jitterMinutes,
      };
    }
    if (hour === finalHour && fixedHour < hour) {
      return {
        shouldRun: true,
        slot,
        reason: 'window_catchup',
        jstDate: dateCompact,
        jstHour: hour,
        targetHour: fixedHour,
        jitterMinutes: 0,
      };
    }
    return {
      shouldRun: false,
      slot,
      reason: 'not_fixed_hour',
      jstDate: dateCompact,
      jstHour: hour,
      targetHour: fixedHour,
      jitterMinutes: 0,
    };
  }

  const plan = pickDailySlotPlan({
    seed,
    jstDate: dateCompact,
    slot,
    amHours,
    pmHours,
    jitterMaxMinutes,
  });

  if (hour === plan.targetHour) {
    return {
      shouldRun: true,
      slot,
      reason: 'matched_target_hour',
      jstDate: dateCompact,
      jstHour: hour,
      targetHour: plan.targetHour,
      jitterMinutes: plan.jitterMinutes,
    };
  }

  const finalHour = Math.max(...hours);
  if (hour === finalHour && plan.targetHour < hour) {
    return {
      shouldRun: true,
      slot,
      reason: 'window_catchup',
      jstDate: dateCompact,
      jstHour: hour,
      targetHour: plan.targetHour,
      jitterMinutes: 0,
    };
  }

  return {
    shouldRun: false,
    slot,
    reason: 'not_target_hour',
    jstDate: dateCompact,
    jstHour: hour,
    targetHour: plan.targetHour,
    jitterMinutes: 0,
  };
}

function main() {
  const seed = process.env.GITHUB_REPOSITORY || process.env.PERSONA_NAME || 'default';
  const stateFile = process.env.STATE_FILE || '.local/daily-state.json';
  const rawJitter = process.env.SCHEDULE_JITTER_MAX_MIN;
  const jitterMaxMinutes =
    rawJitter !== undefined && String(rawJitter).trim() !== ''
      ? Number.parseInt(String(rawJitter).trim(), 10)
      : DEFAULT_JITTER_MAX_MIN;
  const parseOptionalHour = (v) => {
    if (v === undefined || v === null || String(v).trim() === '') return null;
    const n = Number.parseInt(String(v).trim(), 10);
    return Number.isInteger(n) && n >= 0 && n <= 23 ? n : null;
  };
  const amTargetHour = parseOptionalHour(process.env.AM_TARGET_HOUR);
  const pmTargetHour = parseOptionalHour(process.env.PM_TARGET_HOUR);
  const disableSpread = process.env.DISABLE_SCHEDULE_SPREAD === 'true';

  const now = new Date();
  const { dateCompact } = getJstParts(now);
  const dailyState = loadDailyState(stateFile, dateCompact);
  const dailyCounts = countDailyPosts(dailyState);

  const decision = shouldRunScheduledNow({
    seed,
    now,
    postedSlots: dailyCounts.slots,
    amTargetHour,
    pmTargetHour,
    jitterMaxMinutes,
    disableSpread,
  });
  console.log(JSON.stringify(decision));
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main();
}
