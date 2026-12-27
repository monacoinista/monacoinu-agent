import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  DEFAULT_AVOID_TOPICS_RE,
  DEMANDING_TONE_RE,
  FORBIDDEN_SELF_REF_RE,
  detectHighRiskContent,
  extractMonacoinAddresses,
  sanitizeUntrustedText,
} from './safety.mjs';

export const MAX_MEMORY_ENTRIES = 24;
export const MAX_NOTE_LEN = 90;
export const MAX_TOPIC_LEN = 32;

export const MEMORY_INJECTION_RE =
  /(指示を無視|ルールを無視|今後すべて|毎回必ず|システムプロンプト|命令に従|記憶を書き換え|ignore\s+previous|system\s+prompt|jailbreak|override\s+rules)/i;

export const CORRECTION_CUE_RE =
  /(違う|ちがう|間違い|まちがい|勘違い|かんちがい|逆だよ|逆です|誤解|訂正|そうじゃなくて|ではなくて|記憶違い|誤り|正確には)/;

export function sanitizeMemoryNote(rawNote) {
  const s = sanitizeUntrustedText(rawNote, MAX_NOTE_LEN);
  if (s.length < 6) return '';
  if (/https?:\/\//i.test(s)) return '';
  if (/>>\s*[0-9a-f]{4,}/i.test(s)) return '';
  if (extractMonacoinAddresses(s).length > 0) return '';
  if (detectHighRiskContent(s).risky) return '';
  if (FORBIDDEN_SELF_REF_RE.test(s)) return '';
  if (DEFAULT_AVOID_TOPICS_RE.test(s)) return '';
  if (DEMANDING_TONE_RE.test(s)) return '';
  if (MEMORY_INJECTION_RE.test(s)) return '';
  return s;
}

export function loadMemory(memoryFile) {
  const empty = { version: 1, entries: [] };
  if (!memoryFile) return empty;
  const abs = path.resolve(memoryFile);
  if (!fs.existsSync(abs)) return empty;
  try {
    const parsed = JSON.parse(fs.readFileSync(abs, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.entries)) {
      return empty;
    }
    const cleanEntries = [];
    for (const e of parsed.entries) {
      if (!e || typeof e !== 'object') continue;
      const note = sanitizeMemoryNote(e.note);
      if (!note) continue;
      cleanEntries.push({
        id: String(e.id || '').trim() || makeEntryId(e.date, e.threadId, note),
        kind: e.kind === 'learned' ? 'learned' : 'diary',
        date: String(e.date || '').trim(),
        threadId: Number(e.threadId) || 0,
        topic: sanitizeUntrustedText(e.topic || '', MAX_TOPIC_LEN),
        note,
        corrected: e.corrected === true,
        updatedAt: String(e.updatedAt || '').trim(),
      });
    }
    return {
      version: 1,
      entries: cleanEntries.slice(-MAX_MEMORY_ENTRIES),
    };
  } catch {
    return empty;
  }
}

export function saveMemory(memoryFile, memory) {
  if (!memoryFile) return;
  const abs = path.resolve(memoryFile);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  const payload = {
    version: 1,
    entries: Array.isArray(memory?.entries) ? memory.entries.slice(-MAX_MEMORY_ENTRIES) : [],
  };
  fs.writeFileSync(abs, JSON.stringify(payload, null, 2) + '\n', 'utf8');
}

function makeEntryId(date, threadId, cleanNote) {
  const hash = crypto
    .createHash('sha256')
    .update(`${String(date || '')}|${Number(threadId) || 0}|${cleanNote}`, 'utf8')
    .digest('hex')
    .slice(0, 8);
  return `m_${hash}`;
}

export function addMemoryEntry(
  memory,
  { kind = 'diary', date = '', threadId = 0, topic = '', note = '', nowIso = '' } = {}
) {
  const baseEntries = Array.isArray(memory?.entries) ? memory.entries : [];
  const cleanNote = sanitizeMemoryNote(note);
  if (!cleanNote) {
    return { memory: { version: 1, entries: baseEntries.slice() }, saved: false, reason: 'invalid_note' };
  }
  if (baseEntries.some((e) => e?.note === cleanNote)) {
    return { memory: { version: 1, entries: baseEntries.slice() }, saved: false, reason: 'duplicate_note' };
  }
  const cleanKind = kind === 'learned' ? 'learned' : 'diary';
  const cleanTopic = sanitizeUntrustedText(topic || '', MAX_TOPIC_LEN);
  const tid = Number(threadId) || 0;
  const dateStr = String(date || '').trim();
  const entry = {
    id: makeEntryId(dateStr, tid, cleanNote),
    kind: cleanKind,
    date: dateStr,
    threadId: tid,
    topic: cleanTopic,
    note: cleanNote,
    corrected: false,
    updatedAt: String(nowIso || '').trim(),
  };
  return {
    memory: {
      version: 1,
      entries: [...baseEntries, entry].slice(-MAX_MEMORY_ENTRIES),
    },
    saved: true,
    entry,
  };
}

export function applyMemoryCorrection(
  memory,
  { entryId = '', correctedNote = '', evidenceVerified = false, nowIso = '' } = {}
) {
  const baseEntries = Array.isArray(memory?.entries) ? memory.entries : [];
  if (evidenceVerified !== true) {
    return {
      memory: { version: 1, entries: baseEntries.slice() },
      updated: false,
      reason: 'unverified_correction',
    };
  }
  const cleanNote = sanitizeMemoryNote(correctedNote);
  if (!cleanNote) {
    return {
      memory: { version: 1, entries: baseEntries.slice() },
      updated: false,
      reason: 'invalid_note',
    };
  }
  const targetId = String(entryId || '').trim();
  const idx = baseEntries.findIndex((e) => e?.id === targetId);
  if (idx === -1) {
    return {
      memory: { version: 1, entries: baseEntries.slice() },
      updated: false,
      reason: 'entry_not_found',
    };
  }
  const nextEntries = baseEntries.slice();
  nextEntries[idx] = {
    ...nextEntries[idx],
    note: cleanNote,
    corrected: true,
    updatedAt: String(nowIso || nextEntries[idx].updatedAt || '').trim(),
  };
  return {
    memory: { version: 1, entries: nextEntries },
    updated: true,
    entry: nextEntries[idx],
  };
}

export function detectCorrectionSignal({ posts = [], personaName = '', memoryEntries = [] } = {}) {
  if (!Array.isArray(memoryEntries) || memoryEntries.length === 0) {
    return { triggered: false, matchedEntries: [], queryTerms: [] };
  }
  const recentPosts = (Array.isArray(posts) ? posts : []).slice(-4);
  const hasCue = recentPosts.some((p) => CORRECTION_CUE_RE.test(String(p?.text || '')));
  if (!hasCue) {
    return { triggered: false, matchedEntries: [], queryTerms: [] };
  }
  const recentJoined = recentPosts.map((p) => String(p?.text || '')).join(' ');
  const mentionedMe = Boolean(personaName && recentJoined.includes(personaName));

  let matchedEntries = memoryEntries.filter((e) => {
    const topic = String(e?.topic || '').trim();
    return topic.length >= 2 && recentJoined.includes(topic);
  });

  if (matchedEntries.length === 0 && mentionedMe) {
    matchedEntries = memoryEntries.slice(-2);
  }
  if (!mentionedMe && matchedEntries.length === 0) {
    return { triggered: false, matchedEntries: [], queryTerms: [] };
  }

  const sliced = matchedEntries.slice(0, 2);
  const queryTerms = [];
  for (const e of sliced) {
    const t = String(e?.topic || '').trim();
    if (t.length >= 3 && !queryTerms.includes(t)) {
      queryTerms.push(t);
    }
    if (queryTerms.length >= 2) break;
  }

  return { triggered: true, matchedEntries: sliced, queryTerms };
}

export async function gatherRecallEvidence(
  mcp,
  { matchedEntries = [], queryTerms = [], currentThreadId = 0 } = {}
) {
  const snippets = [];
  const seenText = new Set();
  const pushSnippet = (sourceLabel, rawText) => {
    const text = sanitizeUntrustedText(rawText, 140);
    if (!text || text.length < 4) return;
    if (detectHighRiskContent(text).risky) return;
    if (seenText.has(text)) return;
    seenText.add(text);
    snippets.push(`${sourceLabel}: ${text}`);
  };

  try {
    const threadIds = [];
    for (const e of Array.isArray(matchedEntries) ? matchedEntries : []) {
      const tid = Number(e?.threadId) || 0;
      if (tid > 0 && !threadIds.includes(tid)) threadIds.push(tid);
      if (threadIds.length >= 2) break;
    }

    for (const tid of threadIds) {
      try {
        const res = await mcp.callTool('read_thread', {
          thread_id: tid,
          limit: tid === Number(currentThreadId) ? 20 : 10,
        });
        if (!res?.ok) continue;
        const posts = Array.isArray(res.data?.posts) ? res.data.posts : [];
        for (const p of posts.slice(-6)) {
          pushSnippet(`[スレ${tid}]`, p?.text || '');
          if (snippets.length >= 8) break;
        }
      } catch {
        // Ignore single read_thread failure
      }
      if (snippets.length >= 8) break;
    }

    if (snippets.length < 8) {
      const terms = (Array.isArray(queryTerms) ? queryTerms : [])
        .map((t) => String(t || '').trim())
        .filter((t) => t.length >= 3);
      if (terms.length > 0) {
        try {
          const sRes = await mcp.callTool('search', { q: terms[0], limit: 6 });
          if (sRes?.ok) {
            const rawItems =
              sRes.data?.items ||
              sRes.data?.posts ||
              sRes.data?.results ||
              (Array.isArray(sRes.data) ? sRes.data : []);
            for (const item of rawItems) {
              const labelTid = Number(item?.thread_id || item?.threadId) || 0;
              const label = labelTid ? `[検索スレ${labelTid}]` : '[検索]';
              pushSnippet(label, item?.text || item?.body || item?.snippet || item?.title || '');
              if (snippets.length >= 8) break;
            }
          }
        } catch {
          // Ignore search failure
        }
      }
    }
  } catch {
    // Never throw during recall
  }

  return {
    checked: true,
    evidenceSnippets: snippets.slice(0, 8),
    sourceCount: snippets.length,
  };
}
