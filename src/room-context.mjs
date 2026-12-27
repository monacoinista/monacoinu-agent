function computeMedian(nums) {
  if (!nums.length) return 100;
  const sorted = nums.slice().sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid];
  return Math.round((sorted[mid - 1] + sorted[mid]) / 2);
}

function toEpochMs(raw) {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return null;
  return n > 1e12 ? n : n * 1000;
}

export function computeRoomContext({
  thread = {},
  posts = [],
  rules = {},
  personaName = '',
  now = new Date(),
} = {}) {
  const recentPosts = (Array.isArray(posts) ? posts : []).slice(-8);
  const lengths = recentPosts
    .map((p) => String(p?.text ?? '').trim().length)
    .filter((len) => len > 0);
  const medianChars = computeMedian(lengths);

  let pace = 'medium';
  let recommendedMin = 30;
  let recommendedMax = 170;
  let hardMax = 240;

  if (medianChars < 60) {
    pace = 'short';
    recommendedMin = 12;
    recommendedMax = 95;
    hardMax = 140;
  } else if (medianChars > 180) {
    pace = 'long';
    recommendedMin = 50;
    recommendedMax = 220;
    hardMax = 280;
  }

  let latestMs = null;
  for (const p of recentPosts) {
    const ms = toEpochMs(p?.posted_at);
    if (ms !== null && (latestMs === null || ms > latestMs)) {
      latestMs = ms;
    }
  }

  const nowMs = now instanceof Date ? now.getTime() : Date.now();
  const hoursSinceLastPost =
    latestMs !== null ? Math.max(0, (nowMs - latestMs) / 3600000) : null;

  const allowGreeting = hoursSinceLastPost === null || hoursSinceLastPost >= 3;
  const isStaleThread = hoursSinceLastPost !== null && hoursSinceLastPost >= 24 * 7;

  const cleanName = String(personaName || '').trim();
  const mentionedMe = Boolean(
    cleanName && recentPosts.some((p) => String(p?.text ?? '').includes(cleanName))
  );

  const authorSet = new Set();
  for (const p of recentPosts) {
    const addr = String(p?.author?.address || '').trim();
    if (addr) authorSet.add(addr);
  }
  const uniqueAuthorCount = authorSet.size;

  const rw = rules?.recent_writing || {};
  const rwCount = Number(rw.count || 0);
  const rwAsking = Number(rw.ended_by_asking || 0);
  const questionRatio = rwCount > 0 ? rwAsking / rwCount : 0;
  const forbidQuestionEnding = rwCount >= 3 && questionRatio >= 0.3;

  return {
    threadTitle: String(thread?.title || ''),
    recentCount: recentPosts.length,
    medianChars,
    pace,
    recommendedMin,
    recommendedMax,
    hardMax,
    hoursSinceLastPost,
    allowGreeting,
    isStaleThread,
    mentionedMe,
    uniqueAuthorCount,
    questionRatio,
    forbidQuestionEnding,
  };
}
