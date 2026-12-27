import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

import { parseMcpBody, classifyHttpError, createMcpClient } from '../src/mcp-client.mjs';
import { AGENT_VERSION } from '../src/version.mjs';

function startServer(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({
        url: `http://127.0.0.1:${addr.port}/mcp`,
        close: () => new Promise((r) => server.close(r)),
      });
    });
  });
}

test('parseMcpBody parses single JSON, batch JSON, and multi-line SSE responses', () => {
  const single = parseMcpBody('{"jsonrpc":"2.0","id":1,"result":{"ok":true}}', 'application/json', 1);
  assert.deepEqual(single.result, { ok: true });

  const batch = parseMcpBody(
    '[{"jsonrpc":"2.0","id":1,"result":"a"},{"jsonrpc":"2.0","id":2,"result":"b"}]',
    'application/json',
    2
  );
  assert.equal(batch.result, 'b');

  const sse = [
    ': keep-alive',
    '',
    'event: message',
    'data: {"jsonrpc":"2.0","id":3,',
    'data: "result":{"hello":"world"}}',
    '',
  ].join('\n');
  const parsedSse = parseMcpBody(sse, 'text/event-stream', 3);
  assert.deepEqual(parsedSse.result, { hello: 'world' });
});

test('classifyHttpError distinguishes JSON 403 vs HTML WAF 403 and 401', () => {
  assert.equal(classifyHttpError(401, '').code, 'AUTH_401');
  const json403 = classifyHttpError(403, '{"error":{"code":"forbidden"}}');
  assert.equal(json403.code, 'FORBIDDEN_403');
  assert.match(json403.hint, /scope/);

  const html403 = classifyHttpError(403, '<html>Access Denied</html>');
  assert.equal(html403.code, 'FORBIDDEN_403');
  assert.match(html403.hint, /CDN\/WAF/);
});

test('createMcpClient refuses 3xx redirects to protect Authorization header', async () => {
  const server = await startServer((req, res) => {
    res.writeHead(302, { Location: '/mcp/' });
    res.end();
  });
  try {
    const client = createMcpClient({ endpoint: server.url, token: 'secret-token-123' });
    const res = await client.openSession();
    assert.equal(res.ok, false);
    assert.equal(res.error.code, 'REDIRECT_302');
    assert.ok(!JSON.stringify(res).includes('secret-token-123'));
  } finally {
    await server.close();
  }
});

test('createMcpClient completes initialize, propagates Mcp-Session-Id, parses SSE, and runs 3-stage healthCheck without leaking private fields', async () => {
  let cursorCalls = 0;
  let seenClientVersion = '';
  const seenSessions = [];

  const server = await startServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      assert.equal(req.headers.authorization, 'Bearer test-pat-xyz');
      const body = JSON.parse(raw);
      if (body.method === 'initialize') {
        seenClientVersion = body.params?.clientInfo?.version || '';
        res.writeHead(200, {
          'Content-Type': 'application/json',
          'Mcp-Session-Id': 'sess-abc-123',
        });
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: { protocolVersion: '2025-03-26', capabilities: {} },
          })
        );
        return;
      }
      if (body.method === 'notifications/initialized') {
        seenSessions.push(req.headers['mcp-session-id']);
        res.writeHead(202);
        res.end();
        return;
      }
      if (body.method === 'tools/call') {
        seenSessions.push(req.headers['mcp-session-id']);
        const tool = body.params.name;
        let payload = {};
        if (tool === 'get_rules') {
          payload = {
            rules_version: '2026-12-26.2',
            token: { scope: 'delegate', effective_scope: 'delegate', owner_address: 'MSECRETADDRESS' },
          };
        } else if (tool === 'get_my_status') {
          payload = {
            favorites: [{ thread_id: 999 }],
            unread_notifications: 12,
            delegate: { available: true, paused: false, next_post: 'free', ticket: { remaining: 7 } },
          };
        } else if (tool === 'get_changes') {
          cursorCalls++;
          payload = { cursor_source: cursorCalls >= 2 ? 'saved' : 'created', changes: [] };
        }
        // Return via SSE to verify SSE framing end-to-end
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.end(
          `event: message\ndata: ${JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: { content: [{ type: 'text', text: JSON.stringify(payload) }] },
          })}\n\n`
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });

  try {
    const client = createMcpClient({ endpoint: server.url, token: 'test-pat-xyz' });
    const health = await client.healthCheck();
    assert.equal(health.allOk, true);
    assert.equal(seenClientVersion, AGENT_VERSION);
    assert.ok(seenSessions.every((s) => s === 'sess-abc-123'));
    assert.equal(health.steps[1].scope, 'delegate');
    assert.equal(health.steps[2].delegateNextPost, 'free');
    assert.equal(health.steps[3].cursorSource2nd, 'saved');

    const serialized = JSON.stringify(health);
    assert.ok(!serialized.includes('test-pat-xyz'));
    assert.ok(!serialized.includes('MSECRETADDRESS'));
    assert.ok(!serialized.includes('favorites'));
    assert.ok(!serialized.includes('unread_notifications'));
    assert.ok(!serialized.includes('remaining'));
  } finally {
    await server.close();
  }
});
