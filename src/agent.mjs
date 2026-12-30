import { createMcpClient, DEFAULT_MCP_ENDPOINT } from './mcp-client.mjs';
import { AGENT_VERSION } from './version.mjs';
import { createGeminiClient } from './gemini-client.mjs';
import { collectThreadMedia, DEFAULT_MEDIA_ALLOWED_HOSTS } from './media-fetcher.mjs';
import { fetchPortalDigest } from './context-fetcher.mjs';
import { computeRoomContext } from './room-context.mjs';
import {
  DEFAULT_ROLES,
  DEFAULT_ROOM_READING,
  loadPersonaConfig,
  loadContextKnowledge,
  buildPrompts,
  parseModelDecision,
  pickFallbackBody,
} from './prompt-builder.mjs';
import {
  loadDailyState,
  saveDailyState,
  recordDailyPost,
  countDailyPosts,
} from './state.mjs';
import {
  loadMemory,
  saveMemory,
  addMemoryEntry,
  applyMemoryCorrection,
  detectCorrectionSignal,
  gatherRecallEvidence,
} from './memory.mjs';
import {
  assessThreadRisk,
  isAdminOrNoticeThread,
  isSkipDirective,
  normalizeBody,
  sanitizePublicLog,
  sanitizeUntrustedText,
  validatePostBody,
} from './safety.mjs';

export function getJstDateInfo(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Tokyo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date);
  const map = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  const y = map.year;
  const m = map.month;
  const d = map.day;
  return {
    dashed: `${y}-${m}-${d}`,
    compact: `${y}${m}${d}`,
  };
}

export function buildIdempotencyKey({ prefix = 'monachaya-agent', jstCompact, slot, threadId }) {
  const cleanPrefix = String(prefix || 'monachaya-agent').replace(/[^0-9A-Za-z_-]/g, '');
  const rawSlot = String(slot || '').trim().toLowerCase();
  const cleanSlot = rawSlot === 'pm' || /^s\d+$/.test(rawSlot) ? rawSlot : 'am';
  const raw = `${cleanPrefix}-${jstCompact}-${cleanSlot}-${threadId}`;
  const sanitized = raw.replace(/[^0-9A-Za-z_-]/g, '').slice(0, 56);
  return sanitized.length >= 8 ? sanitized : `${sanitized}-00000000`.slice(0, 8);
}

export function checkThreadPostable(thread, postMode = 'guest') {
  if (!thread) return 'no_thread';
  if (thread.state !== 'open') return `state_${thread.state}`;
  if (thread.post_mode === 'chain_only') return 'chain_only';
  if (postMode === 'guest' && thread.agent_post !== true) return 'agent_post_refused';
  return '';
}

export async function fetchBlogTitles(rssUrl, { fetchImpl = fetch, timeoutMs = 5000 } = {}) {
  const cleanUrl = String(rssUrl || '').trim();
  if (!cleanUrl || !/^https:\/\//i.test(cleanUrl)) return [];
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetchImpl(cleanUrl, {
      method: 'GET',
      headers: { Accept: 'application/json, application/atom+xml, application/rss+xml, text/xml' },
      signal: ctrl.signal,
    });
    if (!res.ok) return [];
    const text = await res.text();
    const trimmed = text.trim();
    if (trimmed.startsWith('{')) {
      const j = JSON.parse(trimmed);
      return (j?.feed?.entry || [])
        .map((e) => sanitizeUntrustedText(e?.title?.$t || e?.title || '', 80))
        .filter(Boolean)
        .slice(0, 5);
    }
    const matches = [...trimmed.matchAll(/<title[^>]*>([\s\S]*?)<\/title>/gi)];
    // Skip feed-level title if more than 1 match
    const slice = matches.length > 1 ? matches.slice(1) : matches;
    return slice
      .map((m) =>
        sanitizeUntrustedText(
          String(m[1] || '').replace(/<!\[CDATA\[|\]\]>/g, '').replace(/<[^>]+>/g, ''),
          80
        )
      )
      .filter(Boolean)
      .slice(0, 5);
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
  }
}

function parseNonNegInt(value, fallback) {
  if (value === undefined || value === null || String(value).trim() === '') {
    return fallback;
  }
  const n = Number.parseInt(String(value).trim(), 10);
  return Number.isInteger(n) && n >= 0 ? n : fallback;
}

function parseAllowedSlots(value) {
  if (Array.isArray(value)) {
    const cleaned = value.map((s) => String(s || '').trim().toLowerCase()).filter((s) => s === 'am' || s === 'pm');
    return cleaned.length ? [...new Set(cleaned)] : ['am', 'pm'];
  }
  const raw = String(value ?? '').trim();
  if (!raw) return ['am', 'pm'];
  const cleaned = raw
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter((s) => s === 'am' || s === 'pm');
  return [...new Set(cleaned)];
}

function parseThreadIds(value) {
  const items = Array.isArray(value)
    ? value
    : String(value ?? '')
        .split(',')
        .map((s) => s.trim());
  const ids = [];
  for (const item of items) {
    const s = String(item ?? '').trim();
    if (/^\d+$/.test(s)) {
      const n = Number(s);
      if (!ids.includes(n)) ids.push(n);
    }
  }
  return ids;
}

export async function pickThread(
  mcp,
  {
    preferredThreadId,
    ownerAddress,
    postMode = 'guest',
    allowedThreadIds = [],
    skipAdminThreads = true,
  }
) {
  const ids = [];
  const allowedSet = Array.isArray(allowedThreadIds) && allowedThreadIds.length > 0
    ? new Set(allowedThreadIds.map((x) => Number(x)).filter(Boolean))
    : null;
  const pref = String(preferredThreadId || '').trim();
  const prefNum = /^\d+$/.test(pref) ? Number(pref) : null;
  if (prefNum !== null && (!allowedSet || allowedSet.has(prefNum))) {
    ids.push(prefNum);
  }

  const isExplicitlyAllowed = (id) =>
    (prefNum !== null && id === prefNum) || Boolean(allowedSet && allowedSet.has(id));

  if (allowedSet) {
    for (const id of allowedSet) {
      if (!ids.includes(id)) ids.push(id);
    }
  } else {
    const list = await mcp.callTool('list_threads', { limit: 30 });
    if (list.ok) {
      const arr = Array.isArray(list.data)
        ? list.data
        : list.data.threads || list.data.items || [];
      for (const t of arr) {
        const id = Number(t.thread_id || t.id);
        if (!id || ids.includes(id)) continue;
        if (t.state && t.state !== 'open') continue;
        if (t.post_mode === 'chain_only') continue;
        if (postMode === 'guest' && t.agent_post === false) continue;
        if (skipAdminThreads && !isExplicitlyAllowed(id) && isAdminOrNoticeThread(t)) continue;
        ids.push(id);
      }
    }
  }

  let lastHighRisk = null;

  for (const id of ids.slice(0, 8)) {
    const rt = await mcp.callTool('read_thread', { thread_id: id, limit: 12 });
    if (!rt.ok) continue;
    const thread = rt.data.thread || {};
    if (checkThreadPostable(thread, postMode)) continue;
    if (skipAdminThreads && !isExplicitlyAllowed(id) && isAdminOrNoticeThread(thread)) continue;

    const posts = (rt.data.posts || [])
      .slice()
      .sort((a, b) => (a.posted_at || 0) - (b.posted_at || 0));
    const risk = assessThreadRisk(thread, posts);
    if (risk.risky) {
      if (prefNum !== null && id === prefNum) {
        return {
          threadId: null,
          thread: null,
          posts: [],
          latestRef: '',
          blockedThreadId: id,
          highRiskCategory: risk.category,
        };
      }
      lastHighRisk = { blockedThreadId: id, highRiskCategory: risk.category };
      continue;
    }

    const latest = posts.length ? posts[posts.length - 1] : null;
    if (latest?.author?.address && ownerAddress && latest.author.address === ownerAddress) {
      continue;
    }
    return { threadId: id, thread, posts, latestRef: String(latest?.ref || '') };
  }

  return {
    threadId: null,
    thread: null,
    posts: [],
    latestRef: '',
    blockedThreadId: lastHighRisk?.blockedThreadId || null,
    highRiskCategory: lastHighRisk?.highRiskCategory || '',
  };
}

export function isDiscordWebhook(webhookUrl) {
  return /^https:\/\/(?:ptb\.|canary\.)?discord(?:app)?\.com\/api\/webhooks\//i.test(
    String(webhookUrl || '').trim()
  );
}

export function shouldNotifyResult(result, notifyEvents = 'posted,draft_created,error') {
  const raw = String(notifyEvents || '').trim().toLowerCase();
  if (!raw || raw === 'none' || raw === 'off' || raw === 'false') return false;
  if (raw === 'all' || raw === '*') return true;
  const allowed = raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return allowed.includes(String(result || '').trim().toLowerCase());
}

export function formatNotificationMessage(
  safeSummary = {},
  personaName = '',
  { includeUrl = true } = {}
) {
  const label = personaName ? `【${personaName}】` : '【monacoinu-agent】';
  const r = safeSummary.result || 'unknown';
  const ver = safeSummary.version ? `v${safeSummary.version}` : '';
  const slot = safeSummary.slot || '';
  const headParts = [label, ver, slot].filter(Boolean).join(' ');

  if (r === 'posted') {
    const details = [
      safeSummary.role ? `ロール: ${safeSummary.role}` : '',
      Number.isInteger(safeSummary.bodyLen) ? `${safeSummary.bodyLen}字` : '',
      safeSummary.model ? `モデル: ${safeSummary.model}` : '',
      Number.isInteger(safeSummary.dailyPostsToday) && Number.isInteger(safeSummary.dailyPostLimit)
        ? `本日 ${safeSummary.dailyPostsToday}/${safeSummary.dailyPostLimit}`
        : '',
    ].filter(Boolean);
    const lines = [`${headParts} ✅ 書き込み成功`];
    if (details.length) lines.push(details.join(' / '));
    if (includeUrl !== false) {
      const targetUrl =
        safeSummary.postUrl ||
        (safeSummary.threadId
          ? `https://monachaya.party/thread/${safeSummary.threadId}${safeSummary.ref ? `#${safeSummary.ref}` : ''}`
          : '');
      if (targetUrl) lines.push(`書き込み先: ${targetUrl}`);
    }
    return lines.join('\n');
  }
  if (r === 'draft_created') {
    const details = [
      Number.isInteger(safeSummary.bodyLen) ? `${safeSummary.bodyLen}字` : '',
      safeSummary.model ? `モデル: ${safeSummary.model}` : '',
    ].filter(Boolean);
    const lines = [`${headParts} 📝 下書き作成`];
    if (details.length) lines.push(details.join(' / '));
    if (includeUrl !== false) {
      const targetUrl =
        safeSummary.postUrl ||
        (safeSummary.threadId ? `https://monachaya.party/thread/${safeSummary.threadId}` : '');
      if (targetUrl) lines.push(`確認URL: ${targetUrl}`);
    }
    return lines.join('\n');
  }
  if (r === 'error' || r === 'unknown') {
    const err = safeSummary.errorCode || safeSummary.reason || r;
    return `${headParts} ⚠️ エラー (${err})`;
  }
  const extra = safeSummary.detailReason
    ? `${safeSummary.reason || r} (${safeSummary.detailReason})`
    : safeSummary.reason || r;
  return `${headParts} ℹ️ ${r}: ${extra}`;
}

export function buildWebhookPayload(
  webhookUrl,
  safeSummary = {},
  personaName = '',
  options = {}
) {
  const message = formatNotificationMessage(safeSummary, personaName, options);
  if (isDiscordWebhook(webhookUrl)) {
    return { content: message };
  }
  return { text: message };
}

async function notifyWebhook(
  webhookUrl,
  safeSummary,
  fetchImpl = fetch,
  { personaName = '', notifyEvents = 'posted,draft_created,error', includeUrl = true } = {}
) {
  const clean = String(webhookUrl || '').trim();
  if (!clean || !/^https:\/\//i.test(clean)) return;
  if (!shouldNotifyResult(safeSummary?.result, notifyEvents)) return;
  try {
    await fetchImpl(clean, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(buildWebhookPayload(clean, safeSummary, personaName, { includeUrl })),
    });
  } catch {
    // Ignore webhook failures so agent result is preserved
  }
}

export async function runHealth(config = {}, deps = {}) {
  const now = deps.now ? deps.now() : new Date();
  const mcp =
    deps.mcpClient ||
    createMcpClient({
      endpoint: config.mcpEndpoint || DEFAULT_MCP_ENDPOINT,
      token: config.monachayaToken || '',
      fetchImpl: deps.fetchImpl || fetch,
    });
  const res = await mcp.healthCheck();
  return sanitizePublicLog({
    timestamp: now.toISOString(),
    version: AGENT_VERSION,
    result: res.allOk ? 'ok' : 'error',
    allOk: res.allOk,
    steps: res.steps,
  });
}

export async function runSlot(config = {}, deps = {}) {
  const now = deps.now ? deps.now() : new Date();
  const slot = config.slot === 'pm' ? 'pm' : 'am';
  const postMode = config.postMode === 'draft' ? 'draft' : 'guest';
  const dryRun = config.dryRun !== false; // Safe default: true
  const allowTicket = config.allowTicket === true; // Safe default: false
  const dailyPostLimit = parseNonNegInt(config.dailyPostLimit, 2); // Owner-agreed default: 2 posts/day JST
  const dailyTicketLimit = parseNonNegInt(config.dailyTicketLimit, dailyPostLimit);
  const ticketAllowedSlots = parseAllowedSlots(config.ticketAllowedSlots);
  const ticketMinRemaining = parseNonNegInt(config.ticketMinRemaining, 0);
  const ticketRequireAi = config.ticketRequireAi !== false; // Safe default: true
  const allowedThreadIds = parseThreadIds(config.allowedThreadIds);
  const ticketAllowedThreadIds = parseThreadIds(config.ticketAllowedThreadIds);
  const skipAdminThreads = config.skipAdminThreads !== false; // Safe default: true
  const allowFallback = config.allowFallback === true; // Safe default: false (avoid off-topic generic greetings)
  const enableVision = config.enableVision !== false; // Approach B default: true (falls back to Approach A)
  const allowShareMasterAddress = config.allowShareMasterAddress === true; // Safe fork default: false
  const logPostUrl = config.logPostUrl === true; // Safe public-repo default: false (avoid linking GitHub <-> Monacoin address)
  const enableMemory = config.enableMemory !== false;
  const memoryFile = enableMemory ? String(config.memoryFile || '').trim() : '';
  const memory = enableMemory ? loadMemory(memoryFile) : { version: 1, entries: [] };
  const mediaAllowedHosts = Array.isArray(config.mediaAllowedHosts) && config.mediaAllowedHosts.length
    ? config.mediaAllowedHosts
    : String(config.mediaAllowedHosts || '').trim()
      ? String(config.mediaAllowedHosts)
          .split(',')
          .map((h) => h.trim().toLowerCase())
          .filter(Boolean)
      : DEFAULT_MEDIA_ALLOWED_HOSTS;
  const fetchImpl = deps.fetchImpl || fetch;
  const jst = getJstDateInfo(now);
  const dailyState = loadDailyState(config.stateFile || '', jst.compact);
  const dailyCounts = countDailyPosts(dailyState);

  const baseLog = {
    timestamp: now.toISOString(),
    version: AGENT_VERSION,
    slot,
    mode: postMode,
    dryRun,
  };

  const notifyEvents =
    config.notifyEvents !== undefined ? config.notifyEvents : 'posted,draft_created,error';
  const notifyIncludeUrl = config.notifyIncludeUrl !== false;
  let activePersonaName = String(config.personaName || '').trim();

  const finish = async (fields, previewBody) => {
    const summary = sanitizePublicLog({ ...baseLog, ...fields }, { includePostUrl: logPostUrl });
    if (config.notifyWebhookUrl) {
      const notifySummary = sanitizePublicLog(
        { ...baseLog, ...fields },
        { includePostUrl: notifyIncludeUrl }
      );
      await notifyWebhook(config.notifyWebhookUrl, notifySummary, fetchImpl, {
        personaName: activePersonaName,
        notifyEvents,
        includeUrl: notifyIncludeUrl,
      });
    }
    return previewBody !== undefined ? { summary, previewBody } : { summary };
  };

  const persona =
    deps.persona ||
    loadPersonaConfig({
      personaFile: config.personaFile || 'model/persona.example.json',
      personaNameOverride: config.personaName || '',
      curiosityLevelOverride: config.curiosityLevel || '',
    });
  activePersonaName = persona.personaName || activePersonaName;

  // Zero-Clone Guard: block live posting when PERSONA_NAME is blank
  if (!dryRun && !persona.isConfigured) {
    return finish({ result: 'skipped', reason: 'persona_name_not_configured' });
  }

  // Daily post limit & duplicate slot guard (guest mode only)
  if (postMode === 'guest') {
    if (dailyPostLimit <= 0 || dailyCounts.total >= dailyPostLimit) {
      return finish({
        result: 'skipped',
        reason: 'daily_post_limit_reached',
        dailyPostsToday: dailyCounts.total,
        dailyPostLimit,
      });
    }
    if (dailyCounts.slots.includes(slot)) {
      return finish({
        result: 'skipped',
        reason: 'slot_already_posted_today',
        dailyPostsToday: dailyCounts.total,
        dailyPostLimit,
      });
    }
  }

  if (!config.monachayaToken && !deps.mcpClient) {
    return finish({ result: 'error', errorCode: 'NO_TOKEN' });
  }

  const mcp =
    deps.mcpClient ||
    createMcpClient({
      endpoint: config.mcpEndpoint || DEFAULT_MCP_ENDPOINT,
      token: config.monachayaToken || '',
      fetchImpl,
    });
  const gemini =
    deps.geminiClient ||
    createGeminiClient({
      apiKey: config.geminiApiKey || '',
      model: config.geminiModel || '',
      fetchImpl,
    });

  // 1. Open MCP session & check rules
  const opened = await mcp.openSession();
  if (!opened.ok) {
    return finish({
      result: 'error',
      errorCode: opened.error?.code || 'INIT_FAILED',
      httpStatus: opened.httpStatus || null,
    });
  }

  const rulesRes = await mcp.callTool('get_rules', {});
  if (!rulesRes.ok) {
    return finish({
      result: 'error',
      errorCode: rulesRes.error?.code || 'RULES_FAILED',
    });
  }

  const rules = rulesRes.data || {};
  const scope = rules.token?.effective_scope || rules.token?.scope || '';
  const ownerAddress = rules.token?.owner_address || '';
  const masterAddress = String(config.masterMonacoinAddress || ownerAddress || '').trim();
  const rulesVersion = rules.rules_version || null;

  if (postMode === 'guest' && scope !== 'delegate') {
    return finish({ result: 'skipped', reason: 'scope_not_delegate', rulesVersion });
  }
  if (postMode === 'draft' && scope !== 'draft' && scope !== 'delegate') {
    return finish({ result: 'skipped', reason: 'scope_not_draft', rulesVersion });
  }

  // 2. Delegate availability / ticket safety gate (guest mode only)
  let useTicket = false;
  let delegateMode = postMode === 'draft' ? 'draft' : '';

  if (postMode === 'guest') {
    const statusRes = await mcp.callTool('get_my_status', {});
    if (!statusRes.ok) {
      return finish({
        result: 'error',
        errorCode: statusRes.error?.code || 'STATUS_FAILED',
        rulesVersion,
      });
    }
    const del = statusRes.data?.delegate;
    if (!del) return finish({ result: 'skipped', reason: 'no_delegate_info', rulesVersion });
    if (del.paused === true) return finish({ result: 'skipped', reason: 'paused', rulesVersion });
    if (del.available === false) {
      return finish({ result: 'skipped', reason: 'not_available', rulesVersion });
    }

    if (del.next_post === 'free') {
      useTicket = false;
      delegateMode = 'free';
    } else if (del.next_post === 'ticket') {
      if (!allowTicket) {
        return finish({
          result: 'skipped',
          reason: 'ticket_not_allowed',
          delegateMode: 'ticket',
          rulesVersion,
          dailyPostsToday: dailyCounts.total,
          dailyPostLimit,
        });
      }
      const slotAllowedForTicket =
        ticketAllowedSlots.includes(slot) ||
        (/^s\d+$/.test(String(slot || '')) &&
          ticketAllowedSlots.includes('am') &&
          ticketAllowedSlots.includes('pm'));
      if (!slotAllowedForTicket) {
        return finish({
          result: 'skipped',
          reason: 'ticket_slot_not_allowed',
          delegateMode: 'ticket',
          rulesVersion,
          dailyPostsToday: dailyCounts.total,
          dailyPostLimit,
        });
      }
      if (dailyTicketLimit <= 0 || dailyCounts.tickets >= dailyTicketLimit) {
        return finish({
          result: 'skipped',
          reason: 'daily_ticket_limit_reached',
          delegateMode: 'ticket',
          rulesVersion,
          dailyPostsToday: dailyCounts.total,
          dailyPostLimit,
        });
      }
      const ticket = del.ticket || {};
      if (ticket.unconfirmed === true) {
        return finish({ result: 'skipped', reason: 'ticket_unconfirmed', rulesVersion });
      }
      if (!(Number(ticket.remaining) > 0)) {
        return finish({ result: 'skipped', reason: 'ticket_remaining_0', rulesVersion });
      }
      if (ticket.expires_at && Number(ticket.expires_at) * 1000 < now.getTime()) {
        return finish({ result: 'skipped', reason: 'ticket_expired', rulesVersion });
      }
      if (ticketMinRemaining > 0 && Number(ticket.remaining) <= ticketMinRemaining) {
        return finish({
          result: 'skipped',
          reason: 'ticket_below_min_remaining',
          delegateMode: 'ticket',
          rulesVersion,
          dailyPostsToday: dailyCounts.total,
          dailyPostLimit,
        });
      }
      useTicket = true;
      delegateMode = 'ticket';
    } else {
      return finish({
        result: 'skipped',
        reason: `next_post_${String(del.next_post || 'none')}`,
        delegateMode: String(del.next_post || 'none'),
        rulesVersion,
      });
    }
  }

  // 3. Pick target thread (free roaming skips admin/notice threads unless explicitly allowed)
  let effectiveAllowedThreadIds = allowedThreadIds;
  if (useTicket && ticketAllowedThreadIds.length > 0) {
    if (allowedThreadIds.length > 0) {
      const baseSet = new Set(allowedThreadIds);
      effectiveAllowedThreadIds = ticketAllowedThreadIds.filter((id) => baseSet.has(id));
      if (effectiveAllowedThreadIds.length === 0) {
        return finish({
          result: 'skipped',
          reason: 'no_postable_thread',
          delegateMode,
          rulesVersion,
          dailyPostsToday: dailyCounts.total,
          dailyPostLimit,
        });
      }
    } else {
      effectiveAllowedThreadIds = ticketAllowedThreadIds;
    }
  }

  const picked = await pickThread(mcp, {
    preferredThreadId: config.preferredThreadId || '268010112',
    ownerAddress,
    postMode,
    allowedThreadIds: effectiveAllowedThreadIds,
    skipAdminThreads,
  });
  if (!picked.threadId) {
    if (picked.highRiskCategory) {
      return finish({
        result: 'skipped',
        reason: `high_risk_thread_${picked.highRiskCategory}`,
        threadId: picked.blockedThreadId || null,
        delegateMode,
        rulesVersion,
        dailyPostsToday: dailyCounts.total,
        dailyPostLimit,
      });
    }
    return finish({
      result: 'skipped',
      reason: 'no_postable_thread',
      delegateMode,
      rulesVersion,
      dailyPostsToday: dailyCounts.total,
      dailyPostLimit,
    });
  }

  // 4. Optional public blog RSS titles & Monacoin ecosystem context / recent Monacoinic Times digest
  const blogTitles = config.blogRssUrl
    ? await fetchBlogTitles(config.blogRssUrl, { fetchImpl })
    : [];
  const contextFile =
    config.contextFile !== undefined ? config.contextFile : 'model/monacoin-context.md';
  const monacoinContext = loadContextKnowledge(contextFile);
  const portalDigest = deps.contextFetcher
    ? await deps.contextFetcher(config)
    : config.contextFeedUrl
      ? await fetchPortalDigest({ feedUrl: config.contextFeedUrl, fetchImpl })
      : { loaded: false };

  // 4b. Safe whitelisted media & Monacard details (Approach B; falls back to Approach A honest no-pretend)
  const media = deps.mediaCollector
    ? await deps.mediaCollector(picked.posts, { enableVision, allowedHosts: mediaAllowedHosts })
    : await collectThreadMedia(picked.posts, {
        enableVision,
        allowedHosts: mediaAllowedHosts,
        fetchImpl,
      });

  // 4c. Detect correction cues and recall past thread/search evidence if needed
  let recallEvidence = null;
  if (enableMemory && memory.entries.length > 0) {
    const correctionSignal = detectCorrectionSignal({
      posts: picked.posts,
      personaName: persona.personaName,
      memoryEntries: memory.entries,
    });
    if (correctionSignal.triggered) {
      recallEvidence = await gatherRecallEvidence(mcp, {
        matchedEntries: correctionSignal.matchedEntries,
        queryTerms: correctionSignal.queryTerms,
        currentThreadId: picked.threadId,
      });
    }
  }

  // 5. Compute room context ("reading the room") & generate structured JSON decision
  const roomContext = computeRoomContext({
    thread: picked.thread,
    posts: picked.posts,
    rules,
    personaName: persona.personaName,
    now,
  });
  const prompts = buildPrompts({
    persona,
    slot,
    thread: picked.thread,
    posts: picked.posts,
    rules,
    blogTitles,
    jstDate: jst.dashed,
    roomContext,
    recentRoles: dailyCounts.roles,
    recentStances: dailyCounts.stances,
    media,
    monacoinContext,
    portalDigest,
    allowShareMasterAddress,
    masterAddress,
    enableMemory,
    memoryEntries: memory.entries,
    recallEvidence,
  });

  let finalBody = '';
  let source = 'fallback';
  let chosenRole = '';
  let chosenStance = 'neutral_curious';
  let chosenDecision = null;
  let usedModel = null;
  let lastReject = '';
  let lastRejectReason = '';

  const RETRY_HINTS = {
    too_short: '本文が短すぎます。指定ロールの最小文字数以上で書いてください。',
    too_long: '本文が長すぎます。指定ロールの最大文字数以内に短くまとめてください。',
    no_question: '質問文を含めてください。',
    question_ending_overused: '末尾を「？」で終えず、つぶやき止めの文で終えてください。',
    unnatural_greeting: '継続中の会話なので「おはようございます／こんにちは／こんばんは」等の定型挨拶を入れずに書いてください。',
    has_url: 'URL を含めずに書いてください。',
    has_anchor: '>>stxid アンカーを含めずに書いてください。',
    has_code_fence: 'コードフェンス（```）を含めずに書いてください。',
    unallowed_wallet_address: 'ウォレットアドレスを含めずに書いてください。',
    foreign_wallet_address: '指定されたマスターのアドレス以外のウォレットアドレスは書かないでください。',
    self_reference: '内部実装・APIキー・アクセストークン・GitHub・「私はAI」等のメタ発言を省いてください。',
    demanding_request: '命令・強要口調を避け、理由を添えた任意の協力表現にしてください。',
    ai_cliche: '「おっしゃる通り」「とても素敵ですね」「素晴らしいサービスですね」等のAI構文・お世辞導入を避けて書いてください。',
    consultant_list: '箇条書き・番号付き提案（①②③等）を使わず、話し言葉で1点だけ書いてください。',
    avoid_topic: '避けるべき話題（政治・宗教・健康・投資・個人情報等）を含めずに書いてください。',
  };

  for (let attempt = 0; attempt < 2; attempt++) {
    const attemptPrompts =
      attempt > 0 && lastRejectReason
        ? {
            ...prompts,
            userPrompt: `${prompts.userPrompt}\n\n【再出力メモ（前回の差し戻し理由: ${lastRejectReason}）】\n${RETRY_HINTS[lastRejectReason] || 'ルールと空気読み条件を満たすように書き直してください。'}`,
          }
        : prompts;
    const gen = await gemini.generateText({
      ...attemptPrompts,
      images: media.images,
      jsonMode: true,
    });
    if (gen.safetyBlocked === true) {
      return finish({
        result: 'skipped',
        reason: 'gemini_safety_blocked',
        threadId: picked.threadId,
        delegateMode,
        roomPace: roomContext.pace,
        mediaCount: media.images.length,
        model: gen.model || null,
        rulesVersion,
        dailyPostsToday: dailyCounts.total,
        dailyPostLimit,
      });
    }
    if (gen.model) {
      usedModel = gen.model;
    }
    if (!gen.ok || !gen.text) {
      lastReject = gen.errorCode || 'gemini_empty';
      break;
    }
    const decision = parseModelDecision(gen.text, persona);
    if (!decision.shouldPost || decision.role === 'rom_skip' || isSkipDirective(decision.body)) {
      return finish({
        result: 'skipped',
        reason: 'model_requested_skip',
        threadId: picked.threadId,
        delegateMode,
        role: 'rom_skip',
        stance: decision.stance || 'neutral_curious',
        roomPace: roomContext.pace,
        mediaCount: media.images.length,
        model: usedModel,
        rulesVersion,
        dailyPostsToday: dailyCounts.total,
        dailyPostLimit,
      });
    }

    const roomReading = { ...DEFAULT_ROOM_READING, ...(persona.roomReading || {}) };
    const candidateRole = decision.role || 'casual_note';
    const candidateStance =
      persona.nonSycophancy?.enabled === false
        ? 'neutral_curious'
        : decision.stance || 'neutral_curious';
    const roleSpec =
      persona.roles?.[candidateRole] ||
      DEFAULT_ROLES[candidateRole] ||
      DEFAULT_ROLES.casual_note;
    const minLen = Number.isInteger(roleSpec.minLen) && roleSpec.minLen > 0 ? roleSpec.minLen : 8;
    const rawMax = Number.isInteger(roleSpec.maxLen) && roleSpec.maxLen > 0 ? roleSpec.maxLen : 360;
    const effectiveHardMax = roomReading.syncLength ? roomContext.hardMax || 360 : 360;
    const maxLen = Math.max(minLen, Math.min(rawMax, effectiveHardMax));
    const forbidQuestionEnding =
      roomReading.suppressOverusedQuestions && roomContext.forbidQuestionEnding;
    const forbidGreeting =
      roomReading.suppressGreetingWhenOngoing && !roomContext.allowGreeting;

    const candidate = normalizeBody(decision.body, persona.personaName);
    const check = validatePostBody(candidate, {
      minLen,
      maxLen,
      requireQuestion: persona.requireQuestion && !forbidQuestionEnding,
      forbidQuestionEnding,
      forbidGreeting,
      checkAiCliche: roomReading.avoidAiCliches,
      allowShareMasterAddress,
      masterAddress,
      extraAvoidTopics: persona.extraAvoidTopics,
    });
    if (check.valid) {
      finalBody = candidate;
      chosenRole = candidateRole;
      chosenStance = candidateStance;
      chosenDecision = decision;
      source = 'gemini';
      break;
    }
    if (check.reason.startsWith('high_risk_')) {
      return finish({
        result: 'skipped',
        reason: `output_${check.reason}`,
        threadId: picked.threadId,
        delegateMode,
        roomPace: roomContext.pace,
        mediaCount: media.images.length,
        model: usedModel,
        rulesVersion,
        dailyPostsToday: dailyCounts.total,
        dailyPostLimit,
      });
    }
    lastReject = `body_invalid_${check.reason}`;
    lastRejectReason = check.reason;
  }

  if (!finalBody) {
    // Do not spend a ticket on a static fallback greeting when ticketRequireAi is enabled
    if (useTicket && ticketRequireAi) {
      return finish({
        result: 'skipped',
        reason: 'ticket_requires_ai_body',
        detailReason: lastReject || null,
        threadId: picked.threadId,
        delegateMode,
        roomPace: roomContext.pace,
        source,
        model: usedModel,
        rulesVersion,
        dailyPostsToday: dailyCounts.total,
        dailyPostLimit,
      });
    }
    if (!allowFallback) {
      return finish({
        result: 'skipped',
        reason: lastReject || 'fallback_disabled',
        threadId: picked.threadId,
        delegateMode,
        roomPace: roomContext.pace,
        source,
        model: usedModel,
        rulesVersion,
        dailyPostsToday: dailyCounts.total,
        dailyPostLimit,
      });
    }
    const fb = pickFallbackBody({ persona, slot, seed: now.getUTCDate() });
    const fbCheck = validatePostBody(fb, {
      requireQuestion: persona.requireQuestion && !roomContext.forbidQuestionEnding,
      extraAvoidTopics: persona.extraAvoidTopics,
    });
    if (!fbCheck.valid) {
      return finish({
        result: 'skipped',
        reason: lastReject || `fallback_invalid_${fbCheck.reason}`,
        threadId: picked.threadId,
        delegateMode,
        roomPace: roomContext.pace,
        model: usedModel,
        rulesVersion,
      });
    }
    finalBody = fb;
    chosenRole = 'casual_note';
    source = 'fallback';
  }

  const idempotencyKey = buildIdempotencyKey({
    prefix: config.idempotencyPrefix || 'monachaya-agent',
    jstCompact: jst.compact,
    slot,
    threadId: picked.threadId,
  });

  if (dryRun) {
    return finish(
      {
        result: 'dry_run',
        threadId: picked.threadId,
        delegateMode,
        role: chosenRole,
        stance: chosenStance,
        roomPace: roomContext.pace,
        mediaCount: media.images.length,
        memoryCount: memory.entries.length,
        source,
        model: usedModel,
        bodyLen: finalBody.length,
        rulesVersion,
        dailyPostsToday: dailyCounts.total,
        dailyPostLimit,
      },
      config.showDryRunBody === true ? finalBody : undefined
    );
  }

  // 6. Fresh pre-post check right before submission (including high-risk check)
  const fresh = await mcp.callTool('read_thread', { thread_id: picked.threadId, limit: 8 });
  if (!fresh.ok) {
    return finish({
      result: 'skipped',
      reason: 'prepost_read_failed',
      errorCode: fresh.error?.code || 'READ_FAILED',
      threadId: picked.threadId,
      delegateMode,
      rulesVersion,
    });
  }
  const freshWhy = checkThreadPostable(fresh.data?.thread, postMode);
  if (freshWhy) {
    return finish({
      result: 'skipped',
      reason: `thread_changed_${freshWhy}`,
      threadId: picked.threadId,
      delegateMode,
      rulesVersion,
    });
  }
  const freshRisk = assessThreadRisk(fresh.data?.thread, fresh.data?.posts);
  if (freshRisk.risky) {
    return finish({
      result: 'skipped',
      reason: `high_risk_thread_${freshRisk.category}`,
      threadId: picked.threadId,
      delegateMode,
      rulesVersion,
      dailyPostsToday: dailyCounts.total,
      dailyPostLimit,
    });
  }
  const freshPosts = (fresh.data?.posts || [])
    .slice()
    .sort((a, b) => (a.posted_at || 0) - (b.posted_at || 0));
  const freshLatest = freshPosts.length ? freshPosts[freshPosts.length - 1] : null;
  if (freshLatest?.author?.address && ownerAddress && freshLatest.author.address === ownerAddress) {
    return finish({
      result: 'skipped',
      reason: 'thread_changed_latest_is_owner',
      threadId: picked.threadId,
      delegateMode,
      rulesVersion,
      dailyPostsToday: dailyCounts.total,
      dailyPostLimit,
    });
  }
  if (picked.latestRef && freshLatest?.ref && freshLatest.ref !== picked.latestRef) {
    return finish({
      result: 'skipped',
      reason: 'thread_advanced',
      threadId: picked.threadId,
      delegateMode,
      rulesVersion,
      dailyPostsToday: dailyCounts.total,
      dailyPostLimit,
    });
  }

  // 7. Submit post_guest or create_draft
  if (postMode === 'draft') {
    const draftRes = await mcp.callTool('create_draft', {
      kind: 'guest',
      thread_id: picked.threadId,
      body: finalBody,
      idempotency_key: idempotencyKey,
    });
    if (!draftRes.ok) {
      return finish({
        result: draftRes.networkError ? 'unknown' : 'skipped',
        reason: 'draft_rejected',
        errorCode: draftRes.error?.code || 'DRAFT_FAILED',
        threadId: picked.threadId,
        delegateMode,
        rulesVersion,
      });
    }
    return finish({
      result: 'draft_created',
      threadId: picked.threadId,
      ref: String(draftRes.data?.draft_id || ''),
      postUrl: String(draftRes.data?.url || ''),
      delegateMode,
      source,
      model: usedModel,
      bodyLen: finalBody.length,
      rulesVersion,
    });
  }

  const posted = await mcp.callTool('post_guest', {
    thread_id: picked.threadId,
    body: finalBody,
    idempotency_key: idempotencyKey,
    use_ticket: useTicket,
  });
  if (!posted.ok) {
    return finish({
      result: posted.networkError ? 'unknown' : 'skipped',
      reason: posted.networkError ? 'network_error_resend_same_key' : 'post_rejected',
      errorCode: posted.error?.code || 'POST_FAILED',
      threadId: picked.threadId,
      delegateMode,
      rulesVersion,
    });
  }

  const ref = String(posted.data?.ref || posted.data?.post?.ref || '');
  const postUrl = String(posted.data?.post_url || '');

  // 8. Readback check to confirm visibility
  let visibleOnReadback = false;
  const back = await mcp.callTool('read_thread', { thread_id: picked.threadId, limit: 10 });
  if (back.ok) {
    visibleOnReadback = (back.data?.posts || []).some((p) => p.ref === ref);
  }

  // 9. Persist daily JST post state
  const nextState = recordDailyPost(dailyState, {
    slot,
    threadId: picked.threadId,
    ref,
    usedTicket: useTicket,
    role: chosenRole,
    stance: chosenStance,
    at: now.toISOString(),
  });
  saveDailyState(config.stateFile || '', nextState);
  const nextCounts = countDailyPosts(nextState);

  // 9b. Persist safe 1-line summarized memory (or verified correction)
  let nextMemory = memory;
  let memoryUpdated = false;
  if (enableMemory && memoryFile && chosenDecision) {
    if (
      chosenDecision.memoryCorrection &&
      recallEvidence?.checked &&
      Array.isArray(recallEvidence.evidenceSnippets) &&
      recallEvidence.evidenceSnippets.length > 0
    ) {
      const corrRes = applyMemoryCorrection(nextMemory, {
        entryId: chosenDecision.memoryCorrection.id,
        correctedNote: chosenDecision.memoryCorrection.note,
        evidenceVerified: true,
        nowIso: now.toISOString(),
      });
      if (corrRes.updated) {
        nextMemory = corrRes.memory;
        memoryUpdated = true;
      }
    } else if (chosenDecision.memoryNote) {
      const addRes = addMemoryEntry(nextMemory, {
        kind: chosenDecision.memoryKind,
        date: jst.dashed,
        threadId: picked.threadId,
        topic: chosenDecision.memoryTopic || picked.thread?.title || '',
        note: chosenDecision.memoryNote,
        nowIso: now.toISOString(),
      });
      if (addRes.saved) {
        nextMemory = addRes.memory;
        memoryUpdated = true;
      }
    }
    if (memoryUpdated) {
      saveMemory(memoryFile, nextMemory);
    }
  }

  return finish({
    result: 'posted',
    threadId: picked.threadId,
    ref,
    postUrl,
    visibleOnReadback,
    delegateMode,
    role: chosenRole,
    stance: chosenStance,
    roomPace: roomContext.pace,
    mediaCount: media.images.length,
    memoryCount: nextMemory.entries.length,
    memoryUpdated,
    source,
    model: usedModel,
    bodyLen: finalBody.length,
    rulesVersion,
    dailyPostsToday: nextCounts.total,
    dailyPostLimit,
  });
}
