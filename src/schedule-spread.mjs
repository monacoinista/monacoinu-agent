import crypto from 'node:crypto';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadDailyState, countDailyPosts } from './state.mjs';

export const DEFAULT_AM_HOURS = Object.freeze([6, 7, 8]);
export const DEFAULT_PM_HOURS = Object.freeze([12, 13, 14, 15, 16]);
export const DEFAULT_JITTER_MAX_MIN = 15;
export const DEFAULT_MIN_INTERVAL_HOURS = 4;
export const DEFAULT_DAILY_POST_LIMIT = 2;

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

export function parseCronScheduleJstHour(eventSchedule = '') {
  const raw = String(eventSchedule || '').trim();
  if (!raw) return null;
  const parts = raw.split(/\s+/);
  if (parts.length < 5) return null;
  if (!/^\d+$/.test(parts[1])) return null;
  const utcHour = Number.parseInt(parts[1], 10);
  if (!Number.isInteger(utcHour) || utcHour < 0 || utcHour > 23) return null;
  return {
    utcHour,
    jstHour: (utcHour + 9) % 24,
  };
}

export function shouldRunScheduledNow({
  seed = 'default',
  now = new Date(),
  eventSchedule = '',
  postedSlots = [],
  amHours = DEFAULT_AM_HOURS,
  pmHours = DEFAULT_PM_HOURS,
  amTargetHour = null,
  pmTargetHour = null,
  jitterMaxMinutes = DEFAULT_JITTER_MAX_MIN,
  disableSpread = false,
} = {}) {
  const { dateCompact, hour: actualHour } = getJstParts(now);
  const scheduled = parseCronScheduleJstHour(eventSchedule);
  const hour = scheduled ? scheduled.jstHour : actualHour;
  const delayed = Boolean(scheduled && scheduled.jstHour !== actualHour);
  const meta = {
    jstDate: dateCompact,
    jstHour: actualHour,
    scheduledHour: scheduled ? scheduled.jstHour : null,
    delayed,
  };

  if (delayed && scheduled.jstHour >= 12 && actualHour < 6) {
    return {
      shouldRun: false,
      slot: 'pm',
      reason: 'delayed_past_midnight',
      ...meta,
      targetHour: null,
      jitterMinutes: 0,
    };
  }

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
      ...meta,
      targetHour: null,
      jitterMinutes: 0,
    };
  }

  if (Array.isArray(postedSlots) && postedSlots.includes(slot)) {
    return {
      shouldRun: false,
      slot,
      reason: 'slot_already_posted_today',
      ...meta,
      targetHour: null,
      jitterMinutes: 0,
    };
  }

  if (disableSpread) {
    return {
      shouldRun: true,
      slot,
      reason: 'spread_disabled',
      ...meta,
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
        ...meta,
        targetHour: fixedHour,
        jitterMinutes: delayed ? 0 : plan.jitterMinutes,
      };
    }
    if (hour === finalHour && fixedHour < hour) {
      return {
        shouldRun: true,
        slot,
        reason: 'window_catchup',
        ...meta,
        targetHour: fixedHour,
        jitterMinutes: 0,
      };
    }
    return {
      shouldRun: false,
      slot,
      reason: 'not_fixed_hour',
      ...meta,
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
      ...meta,
      targetHour: plan.targetHour,
      jitterMinutes: delayed ? 0 : plan.jitterMinutes,
    };
  }

  const finalHour = Math.max(...hours);
  if (hour === finalHour && plan.targetHour < hour) {
    return {
      shouldRun: true,
      slot,
      reason: 'window_catchup',
      ...meta,
      targetHour: plan.targetHour,
      jitterMinutes: 0,
    };
  }

  return {
    shouldRun: false,
    slot,
    reason: 'not_target_hour',
    ...meta,
    targetHour: plan.targetHour,
    jitterMinutes: 0,
  };
}

export function getLatestPostMs(posts = []) {
  if (!Array.isArray(posts)) return null;
  let latest = null;
  for (const p of posts) {
    const ms = p?.at ? Date.parse(String(p.at)) : Number.NaN;
    if (Number.isFinite(ms) && (latest === null || ms > latest)) {
      latest = ms;
    }
  }
  return latest;
}

export function pickNextDailySlot(postedSlots = [], limit = DEFAULT_DAILY_POST_LIMIT) {
  const used = new Set(Array.isArray(postedSlots) ? postedSlots : []);
  if (!used.has('am')) return 'am';
  if (!used.has('pm')) return 'pm';
  const maxIndex = Math.max(limit + 2, used.size + 3);
  for (let i = 3; i <= maxIndex; i++) {
    const candidate = `s${i}`;
    if (!used.has(candidate)) return candidate;
  }
  return `s${used.size + 1}`;
}

export function shouldRunDailyQuotaNow({
  now = new Date(),
  postedSlots = [],
  posts = [],
  dailyPostLimit = DEFAULT_DAILY_POST_LIMIT,
  minIntervalHours = undefined,
} = {}) {
  const { dateCompact, hour: actualHour } = getJstParts(now);
  const limit = Math.max(1, Number.parseInt(String(dailyPostLimit ?? DEFAULT_DAILY_POST_LIMIT), 10) || DEFAULT_DAILY_POST_LIMIT);
  const autoDefaultInterval = limit >= 4 ? 2 : limit === 3 ? 3 : DEFAULT_MIN_INTERVAL_HOURS;
  const parsedInterval =
    minIntervalHours === undefined || minIntervalHours === null || String(minIntervalHours).trim() === ''
      ? autoDefaultInterval
      : Number.parseFloat(String(minIntervalHours));
  const intervalHours = Number.isFinite(parsedInterval) && parsedInterval >= 0 ? parsedInterval : autoDefaultInterval;
  const dailyTotal = Math.max(
    Array.isArray(posts) ? posts.length : 0,
    Array.isArray(postedSlots) ? postedSlots.length : 0
  );
  const base = {
    jstDate: dateCompact,
    jstHour: actualHour,
    dailyTotal,
    dailyPostLimit: limit,
    minIntervalHours: intervalHours,
    jitterMinutes: 0,
  };

  if (dailyTotal >= limit) {
    return {
      shouldRun: false,
      slot: '',
      reason: 'daily_limit_reached',
      ...base,
    };
  }

  const latestMs = getLatestPostMs(posts);
  if (latestMs !== null && intervalHours > 0) {
    const elapsedMs = now.getTime() - latestMs;
    const requiredMs = intervalHours * 3600 * 1000;
    if (elapsedMs >= 0 && elapsedMs < requiredMs) {
      return {
        shouldRun: false,
        slot: '',
        reason: 'min_interval_not_elapsed',
        ...base,
      };
    }
  }

  const slot = pickNextDailySlot(postedSlots, limit);
  return {
    shouldRun: true,
    slot,
    reason: 'daily_quota_ready',
    ...base,
  };
}

function main() {
  const seed = process.env.GITHUB_REPOSITORY || process.env.PERSONA_NAME || 'default';
  const stateFile = process.env.STATE_FILE || '.local/daily-state.json';
  const scheduleMode = String(process.env.SCHEDULE_MODE || 'daily_quota').trim().toLowerCase();
  const now = new Date();
  const { dateCompact } = getJstParts(now);
  const dailyState = loadDailyState(stateFile, dateCompact);
  const dailyCounts = countDailyPosts(dailyState);

  if (scheduleMode !== 'window') {
    const decision = shouldRunDailyQuotaNow({
      now,
      postedSlots: dailyCounts.slots,
      posts: dailyState.posts,
      dailyPostLimit: process.env.DAILY_POST_LIMIT,
      minIntervalHours: process.env.MIN_POST_INTERVAL_HOURS,
    });
    console.log(JSON.stringify(decision));
    return;
  }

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

  const decision = shouldRunScheduledNow({
    seed,
    now,
    eventSchedule: process.env.EVENT_SCHEDULE || '',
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
