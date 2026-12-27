import { scrubSecrets } from './safety.mjs';
import { AGENT_VERSION } from './version.mjs';

export const DEFAULT_MCP_ENDPOINT = 'https://monachaya.party/mcp';
export const MCP_PROTOCOL_VERSION = '2025-03-26';

export function parseMcpBody(text, contentType, expectId) {
  const body = String(text ?? '').trim();
  if (!body) return null;
  const ct = String(contentType ?? '').toLowerCase();

  if (!ct.includes('text/event-stream') && (body[0] === '{' || body[0] === '[')) {
    const parsed = JSON.parse(body);
    if (Array.isArray(parsed)) {
      return parsed.find((x) => x && x.id === expectId) || parsed[parsed.length - 1] || null;
    }
    return parsed;
  }

  // SSE: blank-line delimited events; concatenate multiple data: lines with newlines
  const events = [];
  let dataLines = [];
  for (const line of body.split(/\r?\n/)) {
    if (line === '') {
      if (dataLines.length) {
        events.push(dataLines.join('\n'));
        dataLines = [];
      }
      continue;
    }
    if (line.startsWith('data:')) {
      dataLines.push(line.slice(5).replace(/^ /, ''));
    }
  }
  if (dataLines.length) {
    events.push(dataLines.join('\n'));
  }

  let last = null;
  for (const ev of events) {
    try {
      const obj = JSON.parse(ev);
      if (obj && obj.id === expectId) return obj;
      if (obj && (obj.result !== undefined || obj.error !== undefined)) last = obj;
    } catch {
      // Ignore keep-alive comments or empty data frames
    }
  }
  return last;
}

export function classifyHttpError(status, text) {
  if (status === 401) {
    return {
      code: 'AUTH_401',
      hint: 'Token missing, expired, or revoked. Re-issue a personal token with required scope.',
    };
  }
  if (status === 403) {
    const isJson = /^\s*[{[]/.test(String(text ?? ''));
    return {
      code: 'FORBIDDEN_403',
      hint: isJson
        ? 'Authenticated but insufficient scope/permission.'
        : 'Blocked before reaching application (CDN/WAF/proxy). Non-JSON body received.',
    };
  }
  if (status === 405) {
    return {
      code: 'METHOD_405',
      hint: 'Check HTTP method (POST) and ensure endpoint has no trailing slash.',
    };
  }
  if (status === 429) {
    return {
      code: 'RATE_429',
      hint: 'Rate limited; retry later.',
    };
  }
  if (status >= 500) {
    return {
      code: `SERVER_${status}`,
      hint: 'Upstream server error; retry later.',
    };
  }
  return { code: `HTTP_${status}`, hint: '' };
}

export function createMcpClient({
  endpoint = DEFAULT_MCP_ENDPOINT,
  token = '',
  fetchImpl = fetch,
  timeoutMs = 20000,
  clientInfo = { name: 'monacoinu-agent', version: AGENT_VERSION },
} = {}) {
  const cleanEndpoint = String(endpoint || DEFAULT_MCP_ENDPOINT).replace(/\/+$/, '');
  const ctx = {
    nextId: 0,
    protocolVersion: MCP_PROTOCOL_VERSION,
    sessionId: '',
  };

  async function rpc(method, params, isNotification = false) {
    if (!token) {
      return {
        ok: false,
        error: { code: 'NO_TOKEN', hint: 'MONACHAYA_BEARER_TOKEN is not set.' },
      };
    }

    const id = isNotification ? undefined : ++ctx.nextId;
    const payload = { jsonrpc: '2.0', method };
    if (params !== undefined) payload.params = params;
    if (id !== undefined) payload.id = id;

    const headers = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      Authorization: `Bearer ${token}`,
      'MCP-Protocol-Version': ctx.protocolVersion,
    };
    if (ctx.sessionId) {
      headers['Mcp-Session-Id'] = ctx.sessionId;
    }

    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    let res;
    try {
      res = await fetchImpl(cleanEndpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        redirect: 'manual',
        signal: ctrl.signal,
      });
    } catch (err) {
      return {
        ok: false,
        networkError: true,
        error: { code: 'NETWORK', hint: scrubSecrets(err?.message || err).slice(0, 160) },
      };
    } finally {
      clearTimeout(timer);
    }

    const status = res.status;
    if (status >= 300 && status < 400) {
      return {
        ok: false,
        httpStatus: status,
        error: {
          code: `REDIRECT_${status}`,
          hint: 'Redirects are not followed to prevent stripping Authorization header.',
        },
      };
    }

    const text = await res.text();
    if (status < 200 || status >= 300) {
      const cls = classifyHttpError(status, text);
      let detail = '';
      try {
        const j = JSON.parse(text);
        detail = (j.error && (j.error.code || j.error.message)) || '';
      } catch {
        detail = 'non-json body';
      }
      return {
        ok: false,
        httpStatus: status,
        error: {
          code: cls.code,
          hint: cls.hint,
          detail: scrubSecrets(detail).slice(0, 120),
        },
      };
    }

    const sid = res.headers?.get?.('mcp-session-id') || '';
    if (sid) ctx.sessionId = sid;

    if (isNotification) {
      return { ok: true, httpStatus: status };
    }

    let msg;
    try {
      msg = parseMcpBody(text, res.headers?.get?.('content-type') || '', id);
    } catch (err) {
      return {
        ok: false,
        httpStatus: status,
        error: { code: 'PARSE_ERROR', hint: scrubSecrets(err?.message || err).slice(0, 120) },
      };
    }

    if (!msg) {
      return {
        ok: false,
        httpStatus: status,
        error: { code: 'EMPTY_RESPONSE', hint: 'Empty MCP response body.' },
      };
    }
    if (msg.error) {
      return {
        ok: false,
        httpStatus: status,
        error: {
          code: `RPC_${msg.error.code || 'ERR'}`,
          hint: scrubSecrets(msg.error.message || '').slice(0, 160),
        },
      };
    }
    return { ok: true, httpStatus: status, result: msg.result };
  }

  async function openSession() {
    ctx.sessionId = '';
    const init = await rpc('initialize', {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo,
    });
    if (!init.ok) {
      return { ok: false, stage: 'initialize', error: init.error, httpStatus: init.httpStatus };
    }
    if (init.result?.protocolVersion) {
      ctx.protocolVersion = init.result.protocolVersion;
    }
    await rpc('notifications/initialized', undefined, true);
    return { ok: true, protocolVersion: ctx.protocolVersion, hasSessionId: Boolean(ctx.sessionId) };
  }

  async function callTool(name, args = {}) {
    const r = await rpc('tools/call', { name, arguments: args });
    if (!r.ok) return r;

    const res = r.result || {};
    let data = res.structuredContent || null;
    if (!data && Array.isArray(res.content)) {
      const textPart = res.content
        .filter((c) => c && c.type === 'text')
        .map((c) => c.text)
        .join('\n');
      try {
        data = JSON.parse(textPart);
      } catch {
        data = { raw: textPart };
      }
    }

    if (res.isError) {
      const e = (data && data.error) || data || {};
      return {
        ok: false,
        toolError: true,
        error: {
          code: String(e.code || 'TOOL_ERROR'),
          hint: scrubSecrets(e.message || e.raw || '').slice(0, 160),
          retry_at: e.retry_at,
          retry_after_sec: e.retry_after_sec,
        },
      };
    }

    if (data && data.error && !data.thread && !data.ref) {
      return {
        ok: false,
        toolError: true,
        error: {
          code: String(data.error.code || 'TOOL_ERROR'),
          hint: scrubSecrets(data.error.message || '').slice(0, 160),
        },
      };
    }

    return { ok: true, data: data || {} };
  }

  async function healthCheck() {
    const steps = [];
    const opened = await openSession();
    steps.push({
      step: '1 initialize',
      ok: opened.ok,
      errorCode: opened.error?.code || null,
      httpStatus: opened.httpStatus || null,
    });
    if (!opened.ok) {
      return { allOk: false, steps };
    }

    const rules = await callTool('get_rules', {});
    steps.push({
      step: '2a get_rules',
      ok: rules.ok,
      errorCode: rules.error?.code || null,
      scope: rules.ok ? rules.data.token?.effective_scope || rules.data.token?.scope || null : null,
      rulesVersion: rules.ok ? rules.data.rules_version || null : null,
    });

    const status = await callTool('get_my_status', {});
    const d = status.ok ? status.data.delegate || null : null;
    // Privacy: intentionally omit owner_address, favorites, notifications, watches, and ticket counts
    steps.push({
      step: '2b get_my_status',
      ok: status.ok,
      errorCode: status.error?.code || null,
      delegateAvailable: d ? Boolean(d.available) : null,
      delegatePaused: d ? Boolean(d.paused) : null,
      delegateNextPost: d ? String(d.next_post || '') : null,
    });

    const c1 = await callTool('get_changes', { scope: 'all' });
    const c2 = await callTool('get_changes', { scope: 'all' });
    steps.push({
      step: '3 get_changes cursor',
      ok: Boolean(c1.ok && c2.ok && c2.data?.cursor_source === 'saved'),
      errorCode: c1.error?.code || c2.error?.code || null,
      cursorSource2nd: c2.ok ? String(c2.data?.cursor_source || '') : null,
    });

    return {
      allOk: steps.every((s) => s.ok),
      steps,
    };
  }

  return { openSession, callTool, healthCheck };
}
