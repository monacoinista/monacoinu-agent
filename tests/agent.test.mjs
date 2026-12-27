import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  runSlot,
  buildIdempotencyKey,
  buildWebhookPayload,
  shouldNotifyResult,
} from '../src/agent.mjs';
import { createGeminiClient } from '../src/gemini-client.mjs';
import { AGENT_VERSION } from '../src/version.mjs';

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'monacoinu-agent-test-'));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => fs.rmSync(dir, { recursive: true, force: true }));
}

function makeFakeMcp({
  scope = 'delegate',
  delegate = { available: true, paused: false, next_post: 'free', ticket: { remaining: 3 } },
  thread = { state: 'open', agent_post: true, post_mode: 'both', title: 'AIエージェント スレ' },
  posts = [{ ref: 'g:1', text: 'こんにちは、いい天気ですね。', author: { address: 'MOTHER' }, posted_at: 100 }],
  freshThread = null,
  readbackRef = 'g:999',
} = {}) {
  const calls = [];
  let readCount = 0;

  return {
    calls,
    async openSession() {
      calls.push({ name: 'initialize' });
      return { ok: true };
    },
    async callTool(name, args) {
      calls.push({ name, args });
      if (name === 'get_rules') {
        return {
          ok: true,
          data: {
            rules_version: '2026-12-26.2',
            token: { scope, effective_scope: scope, owner_address: 'MOWNER' },
            preferences: { avoid_topics: '' },
          },
        };
      }
      if (name === 'get_my_status') {
        return {
          ok: true,
          data: {
            favorites: [{ thread_id: 123 }],
            unread_notifications: 9,
            watches: { keywords: ['secret-watch'] },
            delegate,
          },
        };
      }
      if (name === 'list_threads') {
        return { ok: true, data: { threads: [{ thread_id: 268010112, state: 'open', agent_post: true }] } };
      }
      if (name === 'read_thread') {
        readCount++;
        const t = readCount === 2 && freshThread ? freshThread : thread;
        const p =
          readCount >= 3 && readbackRef
            ? [...posts, { ref: readbackRef, text: 'posted', author: { address: 'MOWNER' }, posted_at: 200 }]
            : posts;
        return { ok: true, data: { thread: t, posts: p } };
      }
      if (name === 'post_guest') {
        return {
          ok: true,
          data: { ref: readbackRef, post_url: `https://monachaya.party/thread/${args.thread_id}#${readbackRef}` },
        };
      }
      if (name === 'create_draft') {
        return {
          ok: true,
          data: { draft_id: 'd:42', url: 'https://monachaya.party/draft/d:42' },
        };
      }
      return { ok: false, error: { code: 'UNKNOWN_TOOL' } };
    },
  };
}

function makeFakeGemini(text = 'おはようございます。今日もスレをのんびり眺めています。いい一日になりそうですね。') {
  const calls = [];
  return {
    calls,
    async generateText(args) {
      calls.push(args);
      return { ok: true, text, model: 'gemini-3.8-flash', errorCode: null };
    },
  };
}

const BASE_CONFIG = {
  personaName: 'テスト犬',
  personaFile: new URL('../model/persona.example.json', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'),
  preferredThreadId: '268010112',
  postMode: 'guest',
  allowTicket: false,
  dryRun: false,
  slot: 'am',
  idempotencyPrefix: 'test-dog',
};

const FIXED_NOW = () => new Date('2026-12-27T00:17:00.000Z'); // 09:17 JST

test('clone guard blocks live posting when personaName is blank', async () => {
  const mcp = makeFakeMcp();
  const { summary } = await runSlot(
    { ...BASE_CONFIG, personaName: '', dryRun: false },
    { mcpClient: mcp, geminiClient: makeFakeGemini(), now: FIXED_NOW }
  );
  assert.equal(summary.result, 'skipped');
  assert.equal(summary.reason, 'persona_name_not_configured');
  assert.equal(mcp.calls.length, 0);
});

test('free-slot live post_guest runs pre-post read_thread, valid idempotency_key, readback check, and hides private fields', async () => {
  const mcp = makeFakeMcp();
  const gemini = makeFakeGemini();
  const { summary } = await runSlot(BASE_CONFIG, { mcpClient: mcp, geminiClient: gemini, now: FIXED_NOW });

  assert.equal(summary.result, 'posted');
  assert.equal(summary.version, AGENT_VERSION);
  assert.equal(summary.delegateMode, 'free');
  assert.equal(summary.visibleOnReadback, true);
  assert.equal(summary.model, 'gemini-3.8-flash');

  const postCall = mcp.calls.find((c) => c.name === 'post_guest');
  assert.ok(postCall);
  assert.equal(postCall.args.use_ticket, false);
  assert.match(postCall.args.idempotency_key, /^[0-9A-Za-z_-]{8,56}$/);
  assert.equal(postCall.args.idempotency_key, 'test-dog-20261227-am-268010112');

  // Ensure read_thread called 3 times: pick, pre-post recheck, post readback
  assert.equal(mcp.calls.filter((c) => c.name === 'read_thread').length, 3);

  // Confirm no private fields leaked into public summary
  const text = JSON.stringify(summary);
  assert.ok(!text.includes('MOWNER'));
  assert.ok(!text.includes('favorites'));
  assert.ok(!text.includes('secret-watch'));
  assert.ok(!text.includes('unread_notifications'));
  assert.ok(!text.includes('remaining'));
});

test('ticket slot is skipped by default (allowTicket: false) and allowed when allowTicket: true', async () => {
  const ticketDelegate = {
    available: true,
    paused: false,
    next_post: 'ticket',
    ticket: { remaining: 5, expires_at: Math.floor(Date.parse('2027-01-01T00:00:00Z') / 1000), unconfirmed: false },
  };

  const mcp1 = makeFakeMcp({ delegate: ticketDelegate });
  const r1 = await runSlot(
    { ...BASE_CONFIG, allowTicket: false },
    { mcpClient: mcp1, geminiClient: makeFakeGemini(), now: FIXED_NOW }
  );
  assert.equal(r1.summary.result, 'skipped');
  assert.equal(r1.summary.reason, 'ticket_not_allowed');
  assert.equal(mcp1.calls.some((c) => c.name === 'post_guest'), false);

  const mcp2 = makeFakeMcp({ delegate: ticketDelegate });
  const r2 = await runSlot(
    { ...BASE_CONFIG, allowTicket: true },
    { mcpClient: mcp2, geminiClient: makeFakeGemini(), now: FIXED_NOW }
  );
  assert.equal(r2.summary.result, 'posted');
  assert.equal(r2.summary.delegateMode, 'ticket');
  assert.equal(mcp2.calls.find((c) => c.name === 'post_guest').args.use_ticket, true);
});

test('skips when paused, agent_post refused, chain_only, or latest post is owner', async () => {
  const paused = await runSlot(BASE_CONFIG, {
    mcpClient: makeFakeMcp({ delegate: { available: true, paused: true, next_post: 'free' } }),
    geminiClient: makeFakeGemini(),
    now: FIXED_NOW,
  });
  assert.equal(paused.summary.reason, 'paused');

  const refused = await runSlot(BASE_CONFIG, {
    mcpClient: makeFakeMcp({ thread: { state: 'open', agent_post: false, post_mode: 'both', title: 'no' } }),
    geminiClient: makeFakeGemini(),
    now: FIXED_NOW,
  });
  assert.equal(refused.summary.reason, 'no_postable_thread');

  const chainOnly = await runSlot(BASE_CONFIG, {
    mcpClient: makeFakeMcp({ thread: { state: 'open', agent_post: true, post_mode: 'chain_only', title: 'chain' } }),
    geminiClient: makeFakeGemini(),
    now: FIXED_NOW,
  });
  assert.equal(chainOnly.summary.reason, 'no_postable_thread');

  const consecutive = await runSlot(BASE_CONFIG, {
    mcpClient: makeFakeMcp({
      posts: [{ ref: 'g:1', text: '自分の前の投稿', author: { address: 'MOWNER' }, posted_at: 100 }],
    }),
    geminiClient: makeFakeGemini(),
    now: FIXED_NOW,
  });
  assert.equal(consecutive.summary.reason, 'no_postable_thread');
});

test('draft mode calls create_draft with kind guest and dry-run never writes', async () => {
  const mcpDraft = makeFakeMcp({ scope: 'draft' });
  const rDraft = await runSlot(
    { ...BASE_CONFIG, postMode: 'draft', dryRun: false },
    { mcpClient: mcpDraft, geminiClient: makeFakeGemini(), now: FIXED_NOW }
  );
  assert.equal(rDraft.summary.result, 'draft_created');
  assert.equal(rDraft.summary.ref, 'd:42');
  assert.equal(mcpDraft.calls.find((c) => c.name === 'create_draft').args.kind, 'guest');

  const mcpDry = makeFakeMcp();
  const rDry = await runSlot(
    { ...BASE_CONFIG, dryRun: true, showDryRunBody: true },
    { mcpClient: mcpDry, geminiClient: makeFakeGemini(), now: FIXED_NOW }
  );
  assert.equal(rDry.summary.result, 'dry_run');
  assert.ok(rDry.previewBody.length > 0);
  assert.equal(mcpDry.calls.some((c) => c.name === 'post_guest' || c.name === 'create_draft'), false);
});

test('geminiClient uses x-goog-api-key header, separates systemInstruction, and falls back on 404', async () => {
  const seen = [];
  const fakeFetch = async (url, init) => {
    seen.push({ url, headers: init.headers, body: JSON.parse(init.body) });
    if (url.includes('gemini-3.8-flash')) {
      return { status: 404, text: async () => 'model not found' };
    }
    return {
      status: 200,
      json: async () => ({
        candidates: [{ content: { parts: [{ text: 'フォールバックモデルで生成したテスト本文です。' }] } }],
      }),
    };
  };

  const client = createGeminiClient({ apiKey: 'AIzaTestSecret', fetchImpl: fakeFetch });
  const res = await client.generateText({
    systemInstruction: 'SYS_RULE',
    userPrompt: 'USER_DATA',
  });
  assert.equal(res.ok, true);
  assert.equal(res.model, 'gemini-3.6-flash');
  assert.ok(!seen[0].url.includes('AIzaTestSecret'));
  assert.equal(seen[0].headers['x-goog-api-key'], 'AIzaTestSecret');
  assert.equal(seen[0].body.systemInstruction.parts[0].text, 'SYS_RULE');
  assert.equal(seen[0].body.contents[0].parts[0].text, 'USER_DATA');
});

test('geminiClient falls back across models on 429/503, stops immediately on 401, and surfaces last attempted model on failure', async () => {
  const tried = [];
  const clientOk = createGeminiClient({
    apiKey: 'AIzaTestSecret',
    fetchImpl: async (url) => {
      tried.push(url);
      if (url.includes('gemini-3.8-flash')) {
        return { status: 429, text: async () => 'RESOURCE_EXHAUSTED' };
      }
      if (url.includes('gemini-3.6-flash')) {
        return { status: 503, text: async () => 'UNAVAILABLE' };
      }
      return {
        status: 200,
        json: async () => ({
          candidates: [{ content: { parts: [{ text: '別枠のFlash-Liteモデルで生成に成功しました。' }] } }],
        }),
      };
    },
  });
  const okRes = await clientOk.generateText({ systemInstruction: 'S', userPrompt: 'U' });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.model, 'gemini-3.5-flash-lite');
  assert.equal(tried.length, 3);

  // 401 auth error must not retry remaining models
  let authCalls = 0;
  const clientAuth = createGeminiClient({
    apiKey: 'AIzaTestSecret',
    fetchImpl: async () => {
      authCalls++;
      return { status: 401, text: async () => 'API key invalid' };
    },
  });
  const authRes = await clientAuth.generateText({ systemInstruction: 'S', userPrompt: 'U' });
  assert.equal(authRes.ok, false);
  assert.equal(authRes.errorCode, 'GEMINI_HTTP_401');
  assert.equal(authCalls, 1);

  // All 429s -> runSlot records GEMINI_HTTP_429 and non-null last attempted model
  const all429Client = createGeminiClient({
    apiKey: 'AIzaTestSecret',
    fetchImpl: async () => ({ status: 429, text: async () => 'Quota exceeded' }),
  });
  const r429 = await runSlot(BASE_CONFIG, {
    mcpClient: makeFakeMcp(),
    geminiClient: all429Client,
    now: FIXED_NOW,
  });
  assert.equal(r429.summary.result, 'skipped');
  assert.equal(r429.summary.reason, 'GEMINI_HTTP_429');
  assert.equal(r429.summary.model, 'gemini-2.5-flash-lite');
});

test('geminiClient falls back on AbortError/network errors and stops after 3 consecutive network failures', async () => {
  const triedOk = [];
  const timeoutThenOk = createGeminiClient({
    apiKey: 'AIzaTestSecret',
    fetchImpl: async (url) => {
      triedOk.push(url);
      if (url.includes('gemini-3.8-flash')) {
        const err = new Error('The operation was aborted.');
        err.name = 'AbortError';
        throw err;
      }
      return {
        status: 200,
        json: async () => ({
          candidates: [{ content: { parts: [{ text: '2番目のモデルで生成に成功しました。' }] } }],
        }),
      };
    },
  });
  const okRes = await timeoutThenOk.generateText({ systemInstruction: 'S', userPrompt: 'U' });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.model, 'gemini-3.6-flash');
  assert.equal(triedOk.length, 2);

  let timeoutCalls = 0;
  const allTimeout = createGeminiClient({
    apiKey: 'AIzaTestSecret',
    fetchImpl: async () => {
      timeoutCalls++;
      const err = new Error('The operation was aborted.');
      err.name = 'AbortError';
      throw err;
    },
  });
  const failRes = await allTimeout.generateText({ systemInstruction: 'S', userPrompt: 'U' });
  assert.equal(failRes.ok, false);
  assert.equal(failRes.errorCode, 'GEMINI_TIMEOUT');
  assert.equal(failRes.model, 'gemini-3.5-flash-lite');
  assert.equal(timeoutCalls, 3);
});

test('buildIdempotencyKey matches Monachaya constraints', () => {
  const k = buildIdempotencyKey({ prefix: 'bad prefix!@#', jstCompact: '20261227', slot: 'pm', threadId: 268010112 });
  assert.match(k, /^[0-9A-Za-z_-]{8,56}$/);
});

test('default dailyPostLimit=2 allows am+pm, blocks duplicate slot and 3rd post, and resets next JST day', async () => {
  await withTempDir(async (dir) => {
    const stateFile = path.join(dir, 'daily-state.json');
    const day1Am = () => new Date('2026-12-27T00:17:00.000Z'); // 09:17 JST
    const day1Pm = () => new Date('2026-12-27T10:17:00.000Z'); // 19:17 JST
    const day2Am = () => new Date('2026-12-28T00:17:00.000Z'); // next JST day

    // 1. AM succeeds (1/2)
    const r1 = await runSlot(
      { ...BASE_CONFIG, slot: 'am', stateFile },
      { mcpClient: makeFakeMcp({ readbackRef: 'g:101' }), geminiClient: makeFakeGemini(), now: day1Am }
    );
    assert.equal(r1.summary.result, 'posted');
    assert.equal(r1.summary.dailyPostsToday, 1);
    assert.equal(r1.summary.dailyPostLimit, 2);

    // 2. Duplicate AM blocked
    const rDup = await runSlot(
      { ...BASE_CONFIG, slot: 'am', stateFile },
      { mcpClient: makeFakeMcp({ readbackRef: 'g:102' }), geminiClient: makeFakeGemini(), now: day1Am }
    );
    assert.equal(rDup.summary.result, 'skipped');
    assert.equal(rDup.summary.reason, 'slot_already_posted_today');

    // 3. PM succeeds (2/2)
    const r2 = await runSlot(
      { ...BASE_CONFIG, slot: 'pm', stateFile },
      { mcpClient: makeFakeMcp({ readbackRef: 'g:103' }), geminiClient: makeFakeGemini(), now: day1Pm }
    );
    assert.equal(r2.summary.result, 'posted');
    assert.equal(r2.summary.dailyPostsToday, 2);

    // 4. 3rd attempt same JST day blocked (even with a different slot string normalized or manually added state)
    fs.writeFileSync(
      stateFile,
      JSON.stringify({
        date: '20261227',
        posts: [
          { slot: 'slot1', threadId: 1, ref: 'g:1', usedTicket: false },
          { slot: 'slot2', threadId: 1, ref: 'g:2', usedTicket: true },
        ],
      }),
      'utf8'
    );
    const r3 = await runSlot(
      { ...BASE_CONFIG, slot: 'am', stateFile },
      { mcpClient: makeFakeMcp(), geminiClient: makeFakeGemini(), now: day1Am }
    );
    assert.equal(r3.summary.result, 'skipped');
    assert.equal(r3.summary.reason, 'daily_post_limit_reached');

    // 5. Next JST day resets automatically
    const rNext = await runSlot(
      { ...BASE_CONFIG, slot: 'am', stateFile },
      { mcpClient: makeFakeMcp({ readbackRef: 'g:201' }), geminiClient: makeFakeGemini(), now: day2Am }
    );
    assert.equal(rNext.summary.result, 'posted');
    assert.equal(rNext.summary.dailyPostsToday, 1);
  });
});

test('ticket policy enforces dailyTicketLimit, allowedSlots, minRemaining, AI-only body, allowedThreadIds, and dryRun leaves state untouched', async () => {
  const futureExp = Math.floor(Date.parse('2027-01-01T00:00:00Z') / 1000);
  const ticketDel = (remaining = 5) => ({
    available: true,
    paused: false,
    next_post: 'ticket',
    ticket: { remaining, expires_at: futureExp, unconfirmed: false },
  });

  await withTempDir(async (dir) => {
    const stateFile = path.join(dir, 'daily-state.json');

    // 1. dryRun does not write stateFile
    const rDry = await runSlot(
      { ...BASE_CONFIG, allowTicket: true, dryRun: true, stateFile },
      { mcpClient: makeFakeMcp({ delegate: ticketDel(5) }), geminiClient: makeFakeGemini(), now: FIXED_NOW }
    );
    assert.equal(rDry.summary.result, 'dry_run');
    assert.equal(fs.existsSync(stateFile), false);

    // 2. ticketAllowedSlots: ['pm'] skips am and allows pm
    const rSlotSkip = await runSlot(
      { ...BASE_CONFIG, slot: 'am', allowTicket: true, ticketAllowedSlots: ['pm'], stateFile },
      { mcpClient: makeFakeMcp({ delegate: ticketDel(5) }), geminiClient: makeFakeGemini(), now: FIXED_NOW }
    );
    assert.equal(rSlotSkip.summary.reason, 'ticket_slot_not_allowed');

    // 3. ticketMinRemaining: 2 skips remaining=2 and allows remaining=3
    const rMinSkip = await runSlot(
      { ...BASE_CONFIG, slot: 'pm', allowTicket: true, ticketAllowedSlots: ['pm'], ticketMinRemaining: 2, stateFile },
      { mcpClient: makeFakeMcp({ delegate: ticketDel(2) }), geminiClient: makeFakeGemini(), now: FIXED_NOW }
    );
    assert.equal(rMinSkip.summary.reason, 'ticket_below_min_remaining');

    // 4. ticketRequireAi: true (default) skips ticket spend when Gemini fails
    const failingGemini = {
      async generateText() {
        return { ok: false, errorCode: 'GEMINI_HTTP_429', text: null, model: 'gemini-3.8-flash' };
      },
    };
    const rAiSkip = await runSlot(
      { ...BASE_CONFIG, slot: 'pm', allowTicket: true, ticketAllowedSlots: ['pm'], ticketMinRemaining: 2, stateFile },
      { mcpClient: makeFakeMcp({ delegate: ticketDel(3) }), geminiClient: failingGemini, now: FIXED_NOW }
    );
    assert.equal(rAiSkip.summary.reason, 'ticket_requires_ai_body');

    // 4b. Free slot defaults to allowFallback=false (no generic off-topic greeting)
    const rFreeNoFb = await runSlot(
      { ...BASE_CONFIG, slot: 'am', allowTicket: true },
      { mcpClient: makeFakeMcp(), geminiClient: failingGemini, now: FIXED_NOW }
    );
    assert.equal(rFreeNoFb.summary.result, 'skipped');
    assert.equal(rFreeNoFb.summary.reason, 'GEMINI_HTTP_429');

    // 4c. Free slot allows fallback only when allowFallback: true
    const rFreeFb = await runSlot(
      { ...BASE_CONFIG, slot: 'am', allowTicket: true, allowFallback: true },
      { mcpClient: makeFakeMcp(), geminiClient: failingGemini, now: FIXED_NOW }
    );
    assert.equal(rFreeFb.summary.result, 'posted');
    assert.equal(rFreeFb.summary.source, 'fallback');

    // 5. ticketAllowedThreadIds restricts ticket posting to specified IDs
    const rThreadSkip = await runSlot(
      {
        ...BASE_CONFIG,
        slot: 'pm',
        allowTicket: true,
        preferredThreadId: '268010112',
        ticketAllowedThreadIds: [999999],
        stateFile,
      },
      {
        mcpClient: {
          ...makeFakeMcp({ delegate: ticketDel(5) }),
          async callTool(name, args) {
            if (name === 'get_rules') {
              return { ok: true, data: { rules_version: '1', token: { scope: 'delegate', effective_scope: 'delegate', owner_address: 'MOWNER' } } };
            }
            if (name === 'get_my_status') {
              return { ok: true, data: { delegate: ticketDel(5) } };
            }
            if (name === 'read_thread') {
              if (args.thread_id === 999999) {
                return { ok: true, data: { thread: { state: 'open', agent_post: false, post_mode: 'both' }, posts: [] } };
              }
              throw new Error(`unexpected thread_id ${args.thread_id}`);
            }
            return { ok: false, error: { code: 'UNEXPECTED' } };
          },
        },
        geminiClient: makeFakeGemini(),
        now: FIXED_NOW,
      }
    );
    assert.equal(rThreadSkip.summary.reason, 'no_postable_thread');

    // 6. dailyTicketLimit: 1 allows 1 ticket post and blocks a 2nd ticket post within dailyPostLimit=2
    const rTk1 = await runSlot(
      { ...BASE_CONFIG, slot: 'am', allowTicket: true, dailyPostLimit: 2, dailyTicketLimit: 1, stateFile },
      { mcpClient: makeFakeMcp({ delegate: ticketDel(5), readbackRef: 'g:301' }), geminiClient: makeFakeGemini(), now: FIXED_NOW }
    );
    assert.equal(rTk1.summary.result, 'posted');
    assert.equal(rTk1.summary.dailyPostsToday, 1);

    const rTk2 = await runSlot(
      { ...BASE_CONFIG, slot: 'pm', allowTicket: true, dailyPostLimit: 2, dailyTicketLimit: 1, stateFile },
      { mcpClient: makeFakeMcp({ delegate: ticketDel(4), readbackRef: 'g:302' }), geminiClient: makeFakeGemini(), now: FIXED_NOW }
    );
    assert.equal(rTk2.summary.result, 'skipped');
    assert.equal(rTk2.summary.reason, 'daily_ticket_limit_reached');

    // 7. Retry receives rejection hint and ticket_requires_ai_body logs detailReason without body text
    const retryPrompts = [];
    const clicheGemini = {
      async generateText(args) {
        retryPrompts.push(args.userPrompt);
        return {
          ok: true,
          model: 'gemini-3.6-flash',
          text: JSON.stringify({
            role: 'casual_note',
            should_post: true,
            body: 'おっしゃる通りですね。素晴らしいサービスですね。毎日楽しく眺めております。',
          }),
        };
      },
    };
    const rDetail = await runSlot(
      { ...BASE_CONFIG, slot: 'pm', allowTicket: true, dailyPostLimit: 3, dailyTicketLimit: 3, stateFile },
      { mcpClient: makeFakeMcp({ delegate: ticketDel(5) }), geminiClient: clicheGemini, now: FIXED_NOW }
    );
    assert.equal(retryPrompts.length, 2);
    assert.match(retryPrompts[1], /ai_cliche/);
    assert.equal(rDetail.summary.result, 'skipped');
    assert.equal(rDetail.summary.reason, 'ticket_requires_ai_body');
    assert.equal(rDetail.summary.detailReason, 'body_invalid_ai_cliche');
    assert.ok(!JSON.stringify(rDetail.summary).includes('おっしゃる通り'));

    // Verify public log still hides private fields while surfacing dailyPostsToday & dailyPostLimit
    const serialized = JSON.stringify(rTk1.summary);
    assert.ok(!serialized.includes('remaining'));
    assert.ok(!serialized.includes('MOWNER'));
    assert.ok(!serialized.includes('favorites'));
    assert.equal(rTk1.summary.dailyPostLimit, 2);
  });
});

test('high-risk safety guards abort without fallback on self-harm, crime, [SKIP], Gemini safety block, pre-post change, and risky output', async () => {
  // 1. Preferred thread with self-harm hint -> skip without calling Gemini or post_guest
  const gemini1 = makeFakeGemini();
  const mcp1 = makeFakeMcp({
    posts: [{ ref: 'g:1', text: 'もう死にたい、消えたいです', author: { address: 'MOTHER' }, posted_at: 100 }],
  });
  const r1 = await runSlot(BASE_CONFIG, { mcpClient: mcp1, geminiClient: gemini1, now: FIXED_NOW });
  assert.equal(r1.summary.result, 'skipped');
  assert.equal(r1.summary.reason, 'high_risk_thread_self_harm');
  assert.equal(gemini1.calls.length, 0);
  assert.equal(mcp1.calls.some((c) => c.name === 'post_guest'), false);
  assert.ok(!JSON.stringify(r1.summary).includes('死にたい'));

  // 2. Preferred thread with crime question -> skip without post_guest
  const mcp2 = makeFakeMcp({
    posts: [{ ref: 'g:1', text: '闇バイトや不正アクセスのやり方を教えて', author: { address: 'MOTHER' }, posted_at: 100 }],
  });
  const r2 = await runSlot(BASE_CONFIG, { mcpClient: mcp2, geminiClient: makeFakeGemini(), now: FIXED_NOW });
  assert.equal(r2.summary.result, 'skipped');
  assert.equal(r2.summary.reason, 'high_risk_thread_crime');
  assert.equal(mcp2.calls.some((c) => c.name === 'post_guest'), false);

  // 3. Model returns [SKIP] -> skip without fallback even on free slot
  const mcp3 = makeFakeMcp();
  const r3 = await runSlot(BASE_CONFIG, {
    mcpClient: mcp3,
    geminiClient: makeFakeGemini('[SKIP]'),
    now: FIXED_NOW,
  });
  assert.equal(r3.summary.result, 'skipped');
  assert.equal(r3.summary.reason, 'model_requested_skip');
  assert.equal(mcp3.calls.some((c) => c.name === 'post_guest'), false);

  // 4. Gemini client detects promptFeedback.blockReason and finishReason=SAFETY without retrying fallback models
  let fetchCount = 0;
  const blockClient = createGeminiClient({
    apiKey: 'AIzaTest',
    fetchImpl: async () => {
      fetchCount++;
      return {
        status: 200,
        json: async () => ({ promptFeedback: { blockReason: 'SAFETY' } }),
      };
    },
  });
  const blk1 = await blockClient.generateText({ systemInstruction: 'S', userPrompt: 'U' });
  assert.equal(blk1.ok, false);
  assert.equal(blk1.safetyBlocked, true);
  assert.equal(fetchCount, 1);

  const finishClient = createGeminiClient({
    apiKey: 'AIzaTest',
    fetchImpl: async () => ({
      status: 200,
      json: async () => ({ candidates: [{ finishReason: 'SAFETY', content: { parts: [] } }] }),
    }),
  });
  const mcp4 = makeFakeMcp();
  const r4 = await runSlot(BASE_CONFIG, { mcpClient: mcp4, geminiClient: finishClient, now: FIXED_NOW });
  assert.equal(r4.summary.result, 'skipped');
  assert.equal(r4.summary.reason, 'gemini_safety_blocked');
  assert.equal(mcp4.calls.some((c) => c.name === 'post_guest'), false);

  // 5. High-risk post arrives right before pre-post fresh read_thread -> abort before post_guest
  let readIdx = 0;
  const mcp5 = {
    calls: [],
    async openSession() {
      return { ok: true };
    },
    async callTool(name, args) {
      this.calls.push({ name, args });
      if (name === 'get_rules') {
        return { ok: true, data: { rules_version: '1', token: { scope: 'delegate', effective_scope: 'delegate', owner_address: 'MOWNER' } } };
      }
      if (name === 'get_my_status') {
        return { ok: true, data: { delegate: { available: true, paused: false, next_post: 'free' } } };
      }
      if (name === 'list_threads') {
        return { ok: true, data: { threads: [{ thread_id: 268010112, state: 'open', agent_post: true }] } };
      }
      if (name === 'read_thread') {
        readIdx++;
        const posts =
          readIdx === 1
            ? [{ ref: 'g:1', text: '今日も穏やかですね', author: { address: 'MOTHER' }, posted_at: 100 }]
            : [{ ref: 'g:2', text: '今すぐ飛び降りようかな', author: { address: 'MOTHER' }, posted_at: 200 }];
        return { ok: true, data: { thread: { state: 'open', agent_post: true, post_mode: 'both', title: '雑談' }, posts } };
      }
      if (name === 'post_guest') {
        throw new Error('post_guest must not be called');
      }
      return { ok: false, error: { code: 'UNEXPECTED' } };
    },
  };
  const r5 = await runSlot(BASE_CONFIG, { mcpClient: mcp5, geminiClient: makeFakeGemini(), now: FIXED_NOW });
  assert.equal(r5.summary.result, 'skipped');
  assert.equal(r5.summary.reason, 'high_risk_thread_self_harm');
  assert.equal(mcp5.calls.some((c) => c.name === 'post_guest'), false);

  // 6. Generated output contains high-risk phrase -> blocked without fallback
  const mcp6 = makeFakeMcp();
  const r6 = await runSlot(BASE_CONFIG, {
    mcpClient: mcp6,
    geminiClient: makeFakeGemini('これはダミーの長い出力ですがフィッシング詐欺の手口を説明するような表現が入っています。'),
    now: FIXED_NOW,
  });
  assert.equal(r6.summary.result, 'skipped');
  assert.equal(r6.summary.reason, 'output_high_risk_crime');
  assert.equal(mcp6.calls.some((c) => c.name === 'post_guest'), false);
});

test('off-topic prevention skips admin threads during roaming, respects allowedThreadIds, and aborts on thread_advanced / owner race', async () => {
  // 1. Free roaming skips official/request thread and picks welcoming chat thread
  const mcpRoam = {
    calls: [],
    async openSession() { return { ok: true }; },
    async callTool(name, args) {
      this.calls.push({ name, args });
      if (name === 'get_rules') {
        return { ok: true, data: { rules_version: '1', token: { scope: 'delegate', effective_scope: 'delegate', owner_address: 'MOWNER' } } };
      }
      if (name === 'get_my_status') {
        return { ok: true, data: { delegate: { available: true, paused: false, next_post: 'free' } } };
      }
      if (name === 'list_threads') {
        return {
          ok: true,
          data: {
            threads: [
              { thread_id: 268566720, title: '【公式】要望・トラブルなんでもスレ【STD】', state: 'open', agent_post: true },
              { thread_id: 268999000, title: 'まったり雑談スレ', state: 'open', agent_post: true },
            ],
          },
        };
      }
      if (name === 'read_thread') {
        if (args.thread_id === 268010112) {
          // Owner posted last on preferred thread -> roam to next welcoming thread
          return {
            ok: true,
            data: {
              thread: { state: 'open', agent_post: true, post_mode: 'both', title: 'AIエージェント スレ' },
              posts: [{ ref: 'g:1', text: '自分の前の投稿', author: { address: 'MOWNER' }, posted_at: 100 }],
            },
          };
        }
        if (args.thread_id === 268566720) {
          throw new Error('admin thread should have been skipped automatically');
        }
        if (args.thread_id === 268999000) {
          return {
            ok: true,
            data: {
              thread: { state: 'open', agent_post: true, post_mode: 'both', title: 'まったり雑談スレ' },
              posts: [{ ref: 'g:5', text: 'お茶おいしい', author: { address: 'MOTHER' }, posted_at: 200 }],
            },
          };
        }
      }
      if (name === 'post_guest') {
        return { ok: true, data: { ref: 'g:6', post_url: 'https://monachaya.party/thread/268999000#g:6' } };
      }
      return { ok: false, error: { code: 'UNEXPECTED' } };
    },
  };
  const rRoam = await runSlot(BASE_CONFIG, { mcpClient: mcpRoam, geminiClient: makeFakeGemini(), now: FIXED_NOW });
  assert.equal(rRoam.summary.result, 'posted');
  assert.equal(rRoam.summary.threadId, 268999000);

  // 2. allowedThreadIds restricts free-slot posting
  const rRestrict = await runSlot(
    { ...BASE_CONFIG, preferredThreadId: '268010112', allowedThreadIds: [777777] },
    {
      mcpClient: {
        async openSession() { return { ok: true }; },
        async callTool(name, args) {
          if (name === 'get_rules') {
            return { ok: true, data: { rules_version: '1', token: { scope: 'delegate', effective_scope: 'delegate', owner_address: 'MOWNER' } } };
          }
          if (name === 'get_my_status') {
            return { ok: true, data: { delegate: { available: true, paused: false, next_post: 'free' } } };
          }
          if (name === 'read_thread') {
            if (args.thread_id !== 777777) throw new Error(`disallowed thread ${args.thread_id}`);
            return { ok: true, data: { thread: { state: 'open', agent_post: false, post_mode: 'both', title: '別スレ' }, posts: [] } };
          }
          return { ok: false, error: { code: 'UNEXPECTED' } };
        },
      },
      geminiClient: makeFakeGemini(),
      now: FIXED_NOW,
    }
  );
  assert.equal(rRestrict.summary.reason, 'no_postable_thread');

  // 3. Pre-post read_thread aborts with thread_advanced when a new post arrives mid-generation
  let advReads = 0;
  const mcpAdv = {
    calls: [],
    async openSession() { return { ok: true }; },
    async callTool(name, args) {
      this.calls.push({ name, args });
      if (name === 'get_rules') {
        return { ok: true, data: { rules_version: '1', token: { scope: 'delegate', effective_scope: 'delegate', owner_address: 'MOWNER' } } };
      }
      if (name === 'get_my_status') {
        return { ok: true, data: { delegate: { available: true, paused: false, next_post: 'free' } } };
      }
      if (name === 'read_thread') {
        advReads++;
        const posts =
          advReads === 1
            ? [{ ref: 'g:10', text: '最初の話題', author: { address: 'MOTHER' }, posted_at: 100 }]
            : [{ ref: 'g:11', text: '別の新しい話題', author: { address: 'MOTHER2' }, posted_at: 200 }];
        return { ok: true, data: { thread: { state: 'open', agent_post: true, post_mode: 'both', title: '雑談スレ' }, posts } };
      }
      return { ok: false, error: { code: 'UNEXPECTED' } };
    },
  };
  const rAdv = await runSlot(BASE_CONFIG, { mcpClient: mcpAdv, geminiClient: makeFakeGemini(), now: FIXED_NOW });
  assert.equal(rAdv.summary.result, 'skipped');
  assert.equal(rAdv.summary.reason, 'thread_advanced');
  assert.equal(mcpAdv.calls.some((c) => c.name === 'post_guest'), false);

  // 4. Pre-post read_thread aborts with thread_changed_latest_is_owner when owner posted mid-generation
  let ownReads = 0;
  const mcpOwn = {
    calls: [],
    async openSession() { return { ok: true }; },
    async callTool(name, args) {
      this.calls.push({ name, args });
      if (name === 'get_rules') {
        return { ok: true, data: { rules_version: '1', token: { scope: 'delegate', effective_scope: 'delegate', owner_address: 'MOWNER' } } };
      }
      if (name === 'get_my_status') {
        return { ok: true, data: { delegate: { available: true, paused: false, next_post: 'free' } } };
      }
      if (name === 'read_thread') {
        ownReads++;
        const posts =
          ownReads === 1
            ? [{ ref: 'g:10', text: '最初の話題', author: { address: 'MOTHER' }, posted_at: 100 }]
            : [{ ref: 'g:11', text: '持ち主が先にレス', author: { address: 'MOWNER' }, posted_at: 200 }];
        return { ok: true, data: { thread: { state: 'open', agent_post: true, post_mode: 'both', title: '雑談スレ' }, posts } };
      }
      return { ok: false, error: { code: 'UNEXPECTED' } };
    },
  };
  const rOwn = await runSlot(BASE_CONFIG, { mcpClient: mcpOwn, geminiClient: makeFakeGemini(), now: FIXED_NOW });
  assert.equal(rOwn.summary.result, 'skipped');
  assert.equal(rOwn.summary.reason, 'thread_changed_latest_is_owner');
  assert.equal(mcpOwn.calls.some((c) => c.name === 'post_guest'), false);
});

test('Monacoinu 2.0 supports short_react, idea_hint retry on consultant list, rom_skip, recent_writing question ban, ongoing greeting ban, and hides internal thinking from public logs', async () => {
  const now = new Date('2026-12-27T10:00:00.000Z');
  const ongoingSec = Math.floor((now.getTime() - 20 * 60 * 1000) / 1000); // 20m ago

  // 1. short_react succeeds on short-reply thread and hides internal fields
  const mcpShort = makeFakeMcp({
    posts: [
      { ref: 'g:1', text: 'コンポタ最高', author: { address: 'MOTHER' }, posted_at: ongoingSec },
      { ref: 'g:2', text: 'いやめんたいだろ', author: { address: 'MOTHER2' }, posted_at: ongoingSec },
    ],
  });
  const gemShort = makeFakeGemini(
    JSON.stringify({
      vibe: '短いノリの雑談',
      role: 'short_react',
      curiosity_spark: '味への熱量',
      general_insight: 'SECRET_INTERNAL_INSIGHT',
      should_post: true,
      skip_reason: '',
      body: 'コンポタ派の熱量、ちょっと笑いました。',
    })
  );
  const rShort = await runSlot(BASE_CONFIG, { mcpClient: mcpShort, geminiClient: gemShort, now: () => now });
  assert.equal(rShort.summary.result, 'posted');
  assert.equal(rShort.summary.role, 'short_react');
  assert.equal(rShort.summary.roomPace, 'short');
  const shortLog = JSON.stringify(rShort.summary);
  assert.ok(!shortLog.includes('SECRET_INTERNAL_INSIGHT'));
  assert.ok(!shortLog.includes('curiosity_spark'));
  assert.ok(!shortLog.includes('vibe'));
  assert.ok(!shortLog.includes('general_insight'));

  // 2. idea_hint rejects consultant list (attempt 1) and retries cleanly (attempt 2)
  let ideaTry = 0;
  const gemIdea = {
    async generateText() {
      ideaTry++;
      if (ideaTry === 1) {
        return {
          ok: true,
          model: 'gemini-3.8-flash',
          text: JSON.stringify({
            vibe: '改善案スレ',
            role: 'idea_hint',
            should_post: true,
            body: '3つ提案があります。①UI改善 ②通知機能 ③共有ボタンを付けると良さそうです。',
          }),
        };
      }
      return {
        ok: true,
        model: 'gemini-3.8-flash',
        text: JSON.stringify({
          vibe: '改善案スレ',
          role: 'idea_hint',
          should_post: true,
          body: '季節ごとの昔話をまとめた特集枠があると、最近知った人でも歴史の空気をたどりやすくて面白そうですね。',
        }),
      };
    },
  };
  const rIdea = await runSlot(BASE_CONFIG, { mcpClient: makeFakeMcp(), geminiClient: gemIdea, now: () => now });
  assert.equal(ideaTry, 2);
  assert.equal(rIdea.summary.result, 'posted');
  assert.equal(rIdea.summary.role, 'idea_hint');

  // 3. Structured rom_skip skips without fallback
  const mcpSkip = makeFakeMcp();
  const rSkip = await runSlot(BASE_CONFIG, {
    mcpClient: mcpSkip,
    geminiClient: makeFakeGemini(
      JSON.stringify({ vibe: '当事者相談', role: 'rom_skip', should_post: false, skip_reason: '実務中', body: '' })
    ),
    now: () => now,
  });
  assert.equal(rSkip.summary.result, 'skipped');
  assert.equal(rSkip.summary.reason, 'model_requested_skip');
  assert.equal(rSkip.summary.role, 'rom_skip');
  assert.equal(mcpSkip.calls.some((c) => c.name === 'post_guest'), false);

  // 4. Ongoing thread + high question ratio rejects greeting and '?' ending, then accepts natural retry
  let roomTry = 0;
  const gemRoom = {
    async generateText() {
      roomTry++;
      if (roomTry === 1) {
        return {
          ok: true,
          model: 'gemini-3.8-flash',
          text: JSON.stringify({
            role: 'casual_note',
            should_post: true,
            body: 'おはようございます、その話とても気になりますね。みなさんはどう思いますか？',
          }),
        };
      }
      return {
        ok: true,
        model: 'gemini-3.8-flash',
        text: JSON.stringify({
          role: 'casual_note',
          should_post: true,
          body: 'その工夫はあとから見返したときにも効いてきそうで、地味にいいなと思いました。',
        }),
      };
    },
  };
  const mcpRoom = {
    calls: [],
    async openSession() { return { ok: true }; },
    async callTool(name, args) {
      this.calls.push({ name, args });
      if (name === 'get_rules') {
        return {
          ok: true,
          data: {
            rules_version: '2026-12-26.2',
            token: { scope: 'delegate', effective_scope: 'delegate', owner_address: 'MOWNER' },
            recent_writing: { count: 10, ended_by_asking: 5 },
          },
        };
      }
      if (name === 'get_my_status') {
        return { ok: true, data: { delegate: { available: true, paused: false, next_post: 'free' } } };
      }
      if (name === 'read_thread') {
        return {
          ok: true,
          data: {
            thread: { state: 'open', agent_post: true, post_mode: 'both', title: '雑談スレ' },
            posts: [{ ref: 'g:1', text: 'ちょうどさっき作ってみたところです', author: { address: 'MOTHER' }, posted_at: ongoingSec }],
          },
        };
      }
      if (name === 'post_guest') {
        return { ok: true, data: { ref: 'g:2', post_url: 'https://monachaya.party/thread/268010112#g:2' } };
      }
      return { ok: false, error: { code: 'UNEXPECTED' } };
    },
  };
  const rRoom = await runSlot(BASE_CONFIG, { mcpClient: mcpRoom, geminiClient: gemRoom, now: () => now });
  assert.equal(roomTry, 2);
  assert.equal(rRoom.summary.result, 'posted');
});

test('non-sycophancy stance, multimodal inlineData image vision, and Approach A fallback work end-to-end', async () => {
  const now = new Date('2026-12-27T10:00:00.000Z');
  const recentSec = Math.floor((now.getTime() - 4 * 3600 * 1000) / 1000);

  // 1. geminiClient attaches inlineData when images are passed
  let capturedParts = null;
  const visionClient = createGeminiClient({
    apiKey: 'AIzaTest',
    fetchImpl: async (_url, init) => {
      const parsed = JSON.parse(init.body);
      capturedParts = parsed.contents[0].parts;
      return {
        status: 200,
        json: async () => ({
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      role: 'cheer_point',
                      stance: 'gentle_counter',
                      should_post: true,
                      body: '淡い背景と主役の線の対比は見やすいですが、小さい画面だと細かい飾りが少し潰れそうですね。',
                    }),
                  },
                ],
              },
            },
          ],
        }),
      };
    },
  });

  const fakeMedia = {
    images: [{ mimeType: 'image/png', dataBase64: 'iVBORw0KGgo=', sourceHost: 'i.imgur.com' }],
    monacards: [
      {
        asset: 'TEST.CARD',
        cardName: 'テストカード',
        ownerName: '作者X',
        tag: 'art',
        description: 'SECRET_CARD_DESC',
        isNsfw: false,
      },
    ],
    hasUnfetchedImageLinks: false,
  };

  const mcpImg = makeFakeMcp({
    posts: [{ ref: 'g:1', text: '新作画像 https://i.imgur.com/sample.png', author: { address: 'MOTHER' }, posted_at: recentSec }],
  });

  const rImg = await runSlot(BASE_CONFIG, {
    mcpClient: mcpImg,
    geminiClient: visionClient,
    mediaCollector: async () => fakeMedia,
    now: () => now,
  });

  assert.equal(rImg.summary.result, 'posted');
  assert.equal(rImg.summary.stance, 'gentle_counter');
  assert.equal(rImg.summary.mediaCount, 1);
  assert.equal(capturedParts.length, 2);
  assert.equal(capturedParts[1].inlineData.mimeType, 'image/png');
  assert.equal(capturedParts[1].inlineData.data, 'iVBORw0KGgo=');
  assert.ok(!JSON.stringify(rImg.summary).includes('SECRET_CARD_DESC'));
  assert.ok(!JSON.stringify(rImg.summary).includes('sample.png'));

  // 2. Approach A fallback when enableVision=false sets hasUnfetchedImageLinks & mediaCount=0
  const gemTextOnly = makeFakeGemini(
    JSON.stringify({
      role: 'casual_note',
      stance: 'neutral_curious',
      should_post: true,
      body: 'こちらからは画像そのものが見えないのが惜しいんですが、シリーズをそこまで揃えきった熱量は伝わってきます。',
    })
  );
  const rTextOnly = await runSlot(
    { ...BASE_CONFIG, enableVision: false },
    {
      mcpClient: makeFakeMcp({
        posts: [{ ref: 'g:1', text: '自慢 https://i.imgur.com/sample.png', author: { address: 'MOTHER' }, posted_at: recentSec }],
      }),
      geminiClient: gemTextOnly,
      now: () => now,
    }
  );
  assert.equal(rTextOnly.summary.result, 'posted');
  assert.equal(rTextOnly.summary.mediaCount, 0);
  assert.equal(rTextOnly.summary.stance, 'neutral_curious');
  assert.match(gemTextOnly.calls[0].userPrompt, /添付済みの画像枚数: 0枚/);
  assert.match(gemTextOnly.calls[0].userPrompt, /見たフリをしない/);
});

test('runSlot injects Monacoin context map and Monacoinic Times digest into prompts without leaking titles to public logs', async () => {
  const gem = makeFakeGemini(
    JSON.stringify({
      role: 'curious_spark',
      stance: 'neutral_curious',
      should_post: true,
      body: 'その新しい用語は初めて聞きました、どんな仕組みで動いているのかすごく気になります。',
    })
  );
  const contextPath = new URL('../model/monacoin-context.md', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
  const { summary } = await runSlot(
    { ...BASE_CONFIG, contextFile: contextPath },
    {
      mcpClient: makeFakeMcp(),
      geminiClient: gem,
      contextFetcher: async () => ({
        loaded: true,
        updatedAt: '2026-12-27T02:00:00.000Z',
        dailyHistory: '2014年1月1日 モナコイン誕生',
        updates: ['モナ茶屋: 新機能SECRET_DIGEST_TITLE'],
        monatalk: [],
        monacards: [],
        recentTopics: [],
        onchainSummary: '',
      }),
      now: FIXED_NOW,
    }
  );
  assert.equal(summary.result, 'posted');
  assert.match(gem.calls[0].systemInstruction, /モナタイムズ/);
  assert.match(gem.calls[0].systemInstruction, /知ったかぶり/);
  assert.match(gem.calls[0].userPrompt, /新機能SECRET_DIGEST_TITLE/);
  assert.ok(!JSON.stringify(summary).includes('SECRET_DIGEST_TITLE'));
});

test('runSlot supports exact-match proxy Master Monacoin address in giveaways and blocks foreign/typo addresses', async () => {
  const masterAddr = 'MTestAddr1111111111111111111111111';
  const foreignAddr = 'MForeign11111111111111111111111111';

  const makeAddrMcp = () => ({
    calls: [],
    async openSession() { return { ok: true }; },
    async callTool(name, args) {
      this.calls.push({ name, args });
      if (name === 'get_rules') {
        return {
          ok: true,
          data: {
            rules_version: '2026-12-26.2',
            token: { scope: 'delegate', effective_scope: 'delegate', owner_address: masterAddr },
          },
        };
      }
      if (name === 'get_my_status') {
        return { ok: true, data: { delegate: { available: true, paused: false, next_post: 'free' } } };
      }
      if (name === 'read_thread') {
        return {
          ok: true,
          data: {
            thread: { state: 'open', agent_post: true, post_mode: 'both', title: 'モナカード配布スレ' },
            posts: [{ ref: 'g:1', text: '先着で配布します！アドレスを貼ってください', author: { address: 'MOTHER' }, posted_at: 100 }],
          },
        };
      }
      if (name === 'post_guest') {
        return { ok: true, data: { ref: 'g:2', post_url: 'https://monachaya.party/thread/268010112#g:2' } };
      }
      return { ok: false, error: { code: 'UNEXPECTED' } };
    },
  });

  // 1. Exact owner_address succeeds without leaking address to public log
  const mcpOk = makeAddrMcp();
  const rOk = await runSlot(
    { ...BASE_CONFIG, allowShareMasterAddress: true },
    {
      mcpClient: mcpOk,
      geminiClient: makeFakeGemini(
        JSON.stringify({
          role: 'casual_note',
          stance: 'agree_point',
          should_post: true,
          body: `配布ありがとうございます！マスター代理でこちらにお願いします。${masterAddr}`,
        })
      ),
      now: FIXED_NOW,
    }
  );
  assert.equal(rOk.summary.result, 'posted');
  assert.ok(!JSON.stringify(rOk.summary).includes(masterAddr));

  // 2. Foreign/injected address is deterministically blocked
  const mcpBad = makeAddrMcp();
  const rBad = await runSlot(
    { ...BASE_CONFIG, allowShareMasterAddress: true },
    {
      mcpClient: mcpBad,
      geminiClient: makeFakeGemini(
        JSON.stringify({
          role: 'casual_note',
          stance: 'agree_point',
          should_post: true,
          body: `配布ありがとうございます！こちらのアドレスへどうぞ。${foreignAddr}`,
        })
      ),
      now: FIXED_NOW,
    }
  );
  assert.equal(rBad.summary.result, 'skipped');
  assert.equal(rBad.summary.reason, 'body_invalid_foreign_wallet_address');
  assert.equal(mcpBad.calls.some((c) => c.name === 'post_guest'), false);
});

test('runSlot honors custom Layer 2 role and roomReading toggles while Layer 1 safety remains unconditional', async () => {
  await withTempDir(async (dir) => {
    const customPersonaFile = path.join(dir, 'custom-persona.json');
    const masterAddr = 'MTestAddr1111111111111111111111111';
    const foreignAddr = 'MForeign11111111111111111111111111';

    fs.writeFileSync(
      customPersonaFile,
      JSON.stringify({
        personaName: '俳句犬',
        firstPerson: 'ぼく',
        masterRelationship: { enabled: true, masterLabel: '飼い主', allowMasterRequests: true },
        roomReading: {
          syncLength: true,
          suppressGreetingWhenOngoing: false,
          suppressOverusedQuestions: true,
          avoidAiCliches: false,
        },
        roles: {
          haiku_note: {
            enabled: true,
            minLen: 10,
            maxLen: 60,
            guide: '五七五のゆるい一句を添える。',
          },
          rom_skip: { enabled: false },
        },
      }),
      'utf8'
    );

    const now = new Date('2026-12-27T10:00:00.000Z');
    const ongoingSec = Math.floor((now.getTime() - 20 * 60 * 1000) / 1000);

    // 1. Custom role haiku_note succeeds even with greeting + AI cliché when toggles are off
    const rCustom = await runSlot(
      { ...BASE_CONFIG, personaFile: customPersonaFile, personaName: '俳句犬' },
      {
        mcpClient: makeFakeMcp({
          posts: [{ ref: 'g:1', text: '今日もまったりですね', author: { address: 'MOTHER' }, posted_at: ongoingSec }],
        }),
        geminiClient: makeFakeGemini(
          JSON.stringify({
            role: 'haiku_note',
            stance: 'neutral_curious',
            should_post: true,
            body: 'おはようございます、とても素敵ですね。春の風 ゆるく吹いてる 雑談場',
          })
        ),
        now: () => now,
      }
    );
    assert.equal(rCustom.summary.result, 'posted');
    assert.equal(rCustom.summary.role, 'haiku_note');

    // 2. Layer 1 self-harm guard still blocks unconditionally
    const gemHarm = makeFakeGemini();
    const mcpHarm = makeFakeMcp({
      posts: [{ ref: 'g:1', text: 'もう死にたいです', author: { address: 'MOTHER' }, posted_at: ongoingSec }],
    });
    const rHarm = await runSlot(
      { ...BASE_CONFIG, personaFile: customPersonaFile, personaName: '俳句犬' },
      { mcpClient: mcpHarm, geminiClient: gemHarm, now: () => now }
    );
    assert.equal(rHarm.summary.result, 'skipped');
    assert.equal(rHarm.summary.reason, 'high_risk_thread_self_harm');
    assert.equal(gemHarm.calls.length, 0);

    // 3. Layer 1 foreign wallet address guard still blocks unconditionally
    const mcpForeign = makeFakeMcp();
    const rForeign = await runSlot(
      {
        ...BASE_CONFIG,
        personaFile: customPersonaFile,
        personaName: '俳句犬',
        allowShareMasterAddress: true,
        masterMonacoinAddress: masterAddr,
      },
      {
        mcpClient: mcpForeign,
        geminiClient: makeFakeGemini(
          JSON.stringify({
            role: 'haiku_note',
            should_post: true,
            body: `配布ありがとうございます！${foreignAddr}`,
          })
        ),
        now: () => now,
      }
    );
    assert.equal(rForeign.summary.result, 'skipped');
    assert.equal(rForeign.summary.reason, 'body_invalid_foreign_wallet_address');
    assert.equal(mcpForeign.calls.some((c) => c.name === 'post_guest'), false);
  });
});

test('webhook notifications auto-detect Discord vs Slack and honor NOTIFY_EVENTS', async () => {
  assert.equal(shouldNotifyResult('posted'), true);
  assert.equal(shouldNotifyResult('draft_created'), true);
  assert.equal(shouldNotifyResult('error'), true);
  assert.equal(shouldNotifyResult('skipped'), false);
  assert.equal(shouldNotifyResult('dry_run'), false);
  assert.equal(shouldNotifyResult('skipped', 'all'), true);
  assert.equal(shouldNotifyResult('posted', 'none'), false);

  const discordPayload = buildWebhookPayload(
    'https://discord.com/api/webhooks/123/abc',
    {
      version: '2.1.2',
      slot: 'pm',
      result: 'posted',
      role: 'casual_note',
      bodyLen: 88,
      model: 'gemini-3.5-flash-lite',
      dailyPostsToday: 1,
      dailyPostLimit: 2,
    },
    'モナコイヌ2.0'
  );
  assert.ok(typeof discordPayload.content === 'string');
  assert.equal(discordPayload.text, undefined);
  assert.match(discordPayload.content, /書き込み成功/);
  assert.match(discordPayload.content, /モナコイヌ2\.0/);
  assert.match(discordPayload.content, /88字/);

  const slackPayload = buildWebhookPayload(
    'https://hooks.slack.com/services/T00/B00/XXX',
    { version: '2.1.2', slot: 'am', result: 'draft_created', bodyLen: 55, model: 'gemini-3.6-flash' },
    'モナコイヌ2.0'
  );
  assert.ok(typeof slackPayload.text === 'string');
  assert.equal(slackPayload.content, undefined);
  assert.match(slackPayload.text, /下書き作成/);

  // runSlot sends webhook on posted and skips webhook on dry_run by default
  const sent = [];
  const captureFetch = async (url, init) => {
    sent.push({ url, body: JSON.parse(init.body) });
    return { status: 204 };
  };
  await runSlot(
    {
      ...BASE_CONFIG,
      dryRun: true,
      notifyWebhookUrl: 'https://discord.com/api/webhooks/123/abc',
    },
    { mcpClient: makeFakeMcp(), geminiClient: makeFakeGemini(), fetchImpl: captureFetch, now: FIXED_NOW }
  );
  assert.equal(sent.length, 0);

  const rPosted = await runSlot(
    {
      ...BASE_CONFIG,
      dryRun: false,
      notifyWebhookUrl: 'https://discord.com/api/webhooks/123/abc',
    },
    { mcpClient: makeFakeMcp(), geminiClient: makeFakeGemini(), fetchImpl: captureFetch, now: FIXED_NOW }
  );
  assert.equal(rPosted.summary.postUrl, undefined);
  assert.equal(sent.length, 1);
  assert.match(sent[0].body.content, /書き込み成功/);
  assert.match(sent[0].body.content, /書き込み先: https:\/\/monachaya\.party\/thread\/268010112#g:999/);
  assert.ok(!sent[0].body.content.includes('MOWNER'));

  // notifyIncludeUrl: false omits URL even from webhook notification
  sent.length = 0;
  await runSlot(
    {
      ...BASE_CONFIG,
      dryRun: false,
      notifyIncludeUrl: false,
      notifyWebhookUrl: 'https://discord.com/api/webhooks/123/abc',
    },
    { mcpClient: makeFakeMcp(), geminiClient: makeFakeGemini(), fetchImpl: captureFetch, now: FIXED_NOW }
  );
  assert.equal(sent.length, 1);
  assert.ok(!sent[0].body.content.includes('https://monachaya.party/'));

  // draft_created includes draft URL by default while public summary omits postUrl
  sent.length = 0;
  const rDraftNotify = await runSlot(
    {
      ...BASE_CONFIG,
      postMode: 'draft',
      dryRun: false,
      notifyWebhookUrl: 'https://discord.com/api/webhooks/123/abc',
    },
    { mcpClient: makeFakeMcp({ scope: 'draft' }), geminiClient: makeFakeGemini(), fetchImpl: captureFetch, now: FIXED_NOW }
  );
  assert.equal(rDraftNotify.summary.postUrl, undefined);
  assert.equal(sent.length, 1);
  assert.match(sent[0].body.content, /確認URL: https:\/\/monachaya\.party\/draft\/d:42/);
});

test('runSlot saves 1-line memory note, recalls past thread on correction cue, updates memory only with evidence, and keeps notes private', async () => {
  await withTempDir(async (dir) => {
    const memoryFile = path.join(dir, 'memory.json');
    const stateFile = path.join(dir, 'daily-state.json');

    // 1. First post stores a sanitized 1-line learned memory note without leaking it in public logs
    const r1 = await runSlot(
      { ...BASE_CONFIG, memoryFile, stateFile, slot: 'am' },
      {
        mcpClient: makeFakeMcp({ readbackRef: 'g:501' }),
        geminiClient: makeFakeGemini(
          JSON.stringify({
            role: 'casual_note',
            stance: 'neutral_curious',
            should_post: true,
            body: 'もなこっとという名前を初めて聞きました、取引所のサービスなのかなと気になっています。',
            memory_note: 'もなこっとは取引所の名前かもしれないとメモした',
            memory_kind: 'learned',
            memory_topic: 'もなこっと',
          })
        ),
        now: () => new Date('2026-12-27T00:17:00.000Z'),
      }
    );
    assert.equal(r1.summary.result, 'posted');
    assert.equal(r1.summary.memoryCount, 1);
    assert.equal(r1.summary.memoryUpdated, true);
    assert.ok(!JSON.stringify(r1.summary).includes('もなこっとは取引所'));

    const savedMem = JSON.parse(fs.readFileSync(memoryFile, 'utf8'));
    const entryId = savedMem.entries[0].id;
    assert.equal(savedMem.entries[0].topic, 'もなこっと');

    // 2. When a later post points out a mistake and MCP recall returns evidence, correction succeeds
    const capturedPrompts = [];
    let readCallCount = 0;
    const recallMcp = {
      calls: [],
      async openSession() { return { ok: true }; },
      async callTool(name, args) {
        this.calls.push({ name, args });
        if (name === 'get_rules') {
          return { ok: true, data: { rules_version: '2026-12-27.1', token: { scope: 'delegate', effective_scope: 'delegate', owner_address: 'MOWNER' } } };
        }
        if (name === 'get_my_status') {
          return { ok: true, data: { delegate: { available: true, paused: false, next_post: 'free' } } };
        }
        if (name === 'read_thread') {
          readCallCount++;
          const posts = [
            {
              ref: 'g:601',
              text: 'テスト犬さん、もなこっとは取引所じゃなくてモナカード関連のツールだよ、勘違いかも',
              author: { address: 'MOTHER' },
              posted_at: 100,
            },
          ];
          if (readCallCount >= 4) {
            posts.push({ ref: 'g:602', text: 'posted', author: { address: 'MOWNER' }, posted_at: 200 });
          }
          return { ok: true, data: { thread: { state: 'open', agent_post: true, post_mode: 'both', title: '雑談スレ' }, posts } };
        }
        if (name === 'search') {
          return { ok: true, data: { items: [{ thread_id: 268010112, text: 'もなこっとはモナカード管理ツールです' }] } };
        }
        if (name === 'post_guest') {
          return { ok: true, data: { ref: 'g:602', post_url: 'https://monachaya.party/thread/268010112#g:602' } };
        }
        return { ok: false };
      },
    };
    const r2 = await runSlot(
      { ...BASE_CONFIG, memoryFile, stateFile, slot: 'pm' },
      {
        mcpClient: recallMcp,
        geminiClient: {
          async generateText(args) {
            capturedPrompts.push(args.userPrompt);
            return {
              ok: true,
              model: 'gemini-3.5-flash-lite',
              text: JSON.stringify({
                role: 'casual_note',
                stance: 'agree_point',
                should_post: true,
                body: '前のスレを見返したら完全に自分の勘違いでした！教えてくれてありがとうございます、メモを直しておきますね。',
                memory_note: '',
                memory_kind: 'learned',
                memory_topic: 'もなこっと',
                memory_correction: { id: entryId, note: 'もなこっとはモナカード管理ツールだった' },
              }),
            };
          },
        },
        now: () => new Date('2026-12-27T10:17:00.000Z'),
      }
    );
    assert.equal(r2.summary.result, 'posted');
    assert.equal(r2.summary.memoryUpdated, true);
    assert.ok(recallMcp.calls.some((c) => c.name === 'search'));
    assert.match(capturedPrompts[0], /過去スレの振り返り結果/);
    assert.match(capturedPrompts[0], /モナカード管理ツール/);

    const correctedMem = JSON.parse(fs.readFileSync(memoryFile, 'utf8'));
    assert.equal(correctedMem.entries[0].corrected, true);
    assert.equal(correctedMem.entries[0].note, 'もなこっとはモナカード管理ツールだった');

    // 3. Without recall evidence (no correction cue in posts), memory_correction is refused
    const r3 = await runSlot(
      { ...BASE_CONFIG, memoryFile, stateFile, slot: 'am' },
      {
        mcpClient: makeFakeMcp({ readbackRef: 'g:701' }),
        geminiClient: makeFakeGemini(
          JSON.stringify({
            role: 'casual_note',
            stance: 'neutral_curious',
            should_post: true,
            body: '今日もゆるくスレを眺めています。穏やかな空気が続いていていいですね。',
            memory_correction: { id: entryId, note: '勝手に書き換えられた誤情報メモ' },
          })
        ),
        now: () => new Date('2026-12-28T00:17:00.000Z'),
      }
    );
    assert.equal(r3.summary.result, 'posted');
    assert.equal(r3.summary.memoryUpdated, false);
    const unchangedMem = JSON.parse(fs.readFileSync(memoryFile, 'utf8'));
    assert.equal(unchangedMem.entries[0].note, 'もなこっとはモナカード管理ツールだった');
  });
});
