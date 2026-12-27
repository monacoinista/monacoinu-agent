import { sanitizeUntrustedText } from './safety.mjs';

export const DEFAULT_CONTEXT_FEED_URL = 'https://portal.n-ista.org/data/feed.json';
export const DEFAULT_CONTEXT_FEED_FALLBACK_URL =
  'https://raw.githubusercontent.com/monacoinista/monatimes-portal/data/feed.json';

const IPV4_LITERAL_RE = /^\d{1,3}(?:\.\d{1,3}){3}$/;

export function isSafeContextUrl(rawUrl) {
  let u;
  try {
    u = new URL(String(rawUrl || '').trim());
  } catch {
    return false;
  }
  if (u.protocol !== 'https:') return false;
  if (u.username || u.password) return false;
  if (u.port) return false;
  const host = u.hostname.toLowerCase();
  if (!host || host === 'localhost' || host.endsWith('.localhost')) return false;
  if (host.startsWith('[') && host.endsWith(']')) return false;
  if (IPV4_LITERAL_RE.test(host)) return false;
  return true;
}

function emptyDigest() {
  return {
    loaded: false,
    updatedAt: '',
    dailyHistory: '',
    updates: [],
    monatalk: [],
    monacards: [],
    recentTopics: [],
    onchainSummary: '',
  };
}

function pushUnique(arr, seen, text, maxLen, limit) {
  if (arr.length >= limit) return;
  const clean = sanitizeUntrustedText(text, maxLen);
  if (!clean || seen.has(clean)) return;
  seen.add(clean);
  arr.push(clean);
}

export function extractPortalDigest(feedData) {
  if (!feedData || typeof feedData !== 'object' || Array.isArray(feedData) || feedData.maintenance === true) {
    return emptyDigest();
  }

  const hist = feedData.dailyEdition?.history;
  const dailyHistory = hist?.title
    ? sanitizeUntrustedText(`${hist.era ? `${hist.era} ` : ''}${hist.title}`, 100)
    : '';

  const updates = [];
  const seenUpdates = new Set();
  for (const u of Array.isArray(feedData.featuredUpdates) ? feedData.featuredUpdates : []) {
    const label = u?.source ? `${u.source}: ${u.title || ''}` : u?.title || '';
    pushUnique(updates, seenUpdates, label, 90, 4);
  }

  const monatalk = [];
  const seenTalk = new Set();
  for (const a of Array.isArray(feedData.featuredMonatalk) ? feedData.featuredMonatalk : []) {
    pushUnique(monatalk, seenTalk, a?.title, 80, 3);
  }

  const monacards = [];
  const seenCards = new Set();
  const cardPool = [
    ...(Array.isArray(feedData.featuredMonacards) ? feedData.featuredMonacards : []),
    ...(Array.isArray(feedData.featuredMonacotto) ? feedData.featuredMonacotto : []),
  ];
  for (const c of cardPool) {
    pushUnique(monacards, seenCards, c?.title, 80, 3);
  }

  const recentTopics = [];
  const seenTopics = new Set();
  const topicPool = [
    ...(Array.isArray(feedData.featuredMonaledge) ? feedData.featuredMonaledge : []),
    ...(Array.isArray(feedData.featuredNoteJungjung) ? feedData.featuredNoteJungjung : []),
    ...(Array.isArray(feedData.featuredMonadomWiki) ? feedData.featuredMonadomWiki : []),
    ...(Array.isArray(feedData.items) ? feedData.items : []),
  ];
  for (const item of topicPool) {
    pushUnique(recentTopics, seenTopics, item?.title, 80, 4);
  }

  const onchainSummary = sanitizeUntrustedText(feedData.onchainDigest?.summary || '', 120);

  return {
    loaded: true,
    updatedAt: sanitizeUntrustedText(feedData.updatedAt || '', 40),
    dailyHistory,
    updates,
    monatalk,
    monacards,
    recentTopics,
    onchainSummary,
  };
}

export async function fetchPortalDigest({
  feedUrl = DEFAULT_CONTEXT_FEED_URL,
  fallbackUrl = DEFAULT_CONTEXT_FEED_FALLBACK_URL,
  fetchImpl = fetch,
  timeoutMs = 5000,
} = {}) {
  const cleanPrimary = String(feedUrl ?? '').trim();
  if (!cleanPrimary || /^(none|off|false)$/i.test(cleanPrimary)) {
    return emptyDigest();
  }

  const candidates = [...new Set([cleanPrimary, String(fallbackUrl || '').trim()].filter(Boolean))];
  for (const url of candidates) {
    if (!isSafeContextUrl(url)) continue;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetchImpl(url, {
        method: 'GET',
        headers: { Accept: 'application/json' },
        signal: ctrl.signal,
      });
      if (res.status !== 200) continue;
      const json = await res.json();
      const digest = extractPortalDigest(json);
      if (digest.loaded) return digest;
    } catch {
      // Try next fallback URL
    } finally {
      clearTimeout(timer);
    }
  }

  return emptyDigest();
}
