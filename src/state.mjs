import fs from 'node:fs';
import path from 'node:path';

export function loadDailyState(stateFile, jstCompact) {
  const empty = { date: String(jstCompact || ''), posts: [] };
  if (!stateFile) return empty;
  const abs = path.resolve(stateFile);
  if (!fs.existsSync(abs)) return empty;
  try {
    const parsed = JSON.parse(fs.readFileSync(abs, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || parsed.date !== empty.date) {
      return empty;
    }
    return {
      date: empty.date,
      posts: Array.isArray(parsed.posts) ? parsed.posts : [],
    };
  } catch {
    return empty;
  }
}

export function saveDailyState(stateFile, state) {
  if (!stateFile) return;
  const abs = path.resolve(stateFile);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, JSON.stringify(state, null, 2) + '\n', 'utf8');
}

export function recordDailyPost(
  state,
  { slot, threadId, ref = '', usedTicket = false, role = '', stance = '', at = '' }
) {
  const basePosts = Array.isArray(state?.posts) ? state.posts : [];
  const exists = basePosts.some(
    (p) => (ref && p?.ref === ref) || (slot && p?.slot === slot)
  );
  if (exists) {
    return { date: String(state?.date || ''), posts: basePosts.slice() };
  }
  return {
    date: String(state?.date || ''),
    posts: [
      ...basePosts,
      {
        slot: String(slot || ''),
        threadId: Number(threadId) || 0,
        ref: String(ref || ''),
        usedTicket: usedTicket === true,
        role: String(role || ''),
        stance: String(stance || ''),
        at: String(at || ''),
      },
    ],
  };
}

export function countDailyPosts(state) {
  const posts = Array.isArray(state?.posts) ? state.posts : [];
  return {
    total: posts.length,
    tickets: posts.filter((p) => p?.usedTicket === true).length,
    slots: posts.map((p) => String(p?.slot || '')).filter(Boolean),
    roles: posts.map((p) => String(p?.role || '')).filter(Boolean),
    stances: posts.map((p) => String(p?.stance || '')).filter(Boolean),
  };
}
