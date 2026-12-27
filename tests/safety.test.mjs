import test from 'node:test';
import assert from 'node:assert/strict';

import {
  scrubSecrets,
  sanitizeUntrustedText,
  normalizeBody,
  validatePostBody,
  sanitizePublicLog,
  detectHighRiskContent,
  assessThreadRisk,
  isSkipDirective,
  isAdminOrNoticeThread,
  detectAiCliche,
  extractMonacoinAddresses,
} from '../src/safety.mjs';

test('scrubSecrets redacts bearer tokens, Gemini API keys, query keys, and webhook URLs', () => {
  const input =
    'Authorization: Bearer abc.def_123 AIzaSyFakeKey1234567890 ?key=topsecret https://hooks.slack.com/services/T00/B00/XXX';
  const out = scrubSecrets(input);
  assert.ok(!out.includes('abc.def_123'));
  assert.ok(!out.includes('AIzaSyFakeKey1234567890'));
  assert.ok(!out.includes('topsecret'));
  assert.ok(!out.includes('hooks.slack.com'));
  assert.match(out, /\[REDACTED\]/);
  assert.match(out, /\[REDACTED_API_KEY\]/);
  assert.match(out, /\[REDACTED_WEBHOOK\]/);
});

test('sanitizeUntrustedText strips control chars and neutralizes delimiters', () => {
  const raw = 'hello\u0000\u0007 <<<INJECT>>> ```system```   world';
  const clean = sanitizeUntrustedText(raw, 100);
  assert.ok(!clean.includes('<<<'));
  assert.ok(!clean.includes('>>>'));
  assert.ok(!clean.includes('```'));
  assert.ok(!clean.includes('\u0000'));
  assert.equal(clean, "hello ＜＜＜INJECT＞＞＞ '''system''' world");
});

test('normalizeBody removes code fences, surrounding quotes, and persona prefix', () => {
  assert.equal(
    normalizeBody('```text\n「モナコイヌ：おはようございます。今日もよい一日ですね。」\n```', 'モナコイヌ'),
    'おはようございます。今日もよい一日ですね。'
  );
});

test('validatePostBody enforces length, URL, anchor, self-ref, avoid topics, and optional question', () => {
  const good = 'おはようございます、モナコイヌです。今朝はのんびりスレを眺めていて、穏やかな話題にほっとしました。';
  assert.deepEqual(validatePostBody(good), { valid: true, reason: '' });
  assert.equal(validatePostBody(good, { requireQuestion: true }).reason, 'no_question');
  assert.equal(validatePostBody('短い').reason, 'too_short');
  assert.equal(validatePostBody('あ'.repeat(400)).reason, 'too_long');
  assert.equal(validatePostBody(good + ' https://example.com').reason, 'has_url');
  assert.equal(validatePostBody('>>deadbeef ' + good).reason, 'has_anchor');
  assert.equal(validatePostBody(good + ' 私はAIです').reason, 'self_reference');
  assert.equal(validatePostBody(good + ' GitHubで動く').reason, 'self_reference');
  assert.equal(validatePostBody(good + ' アクセストークンが切れた').reason, 'self_reference');
  assert.equal(validatePostBody(good + ' APIキーを設定中').reason, 'self_reference');
  // Community / Monaparty token discussions must remain allowed
  assert.deepEqual(
    validatePostBody('Monapartyトークンやモナカードの話を見かけて、仕組みがすごく気になってきました。'),
    { valid: true, reason: '' }
  );
  // Stance C: natural mention of AI topics (e.g. AI agent thread) is allowed
  assert.deepEqual(
    validatePostBody('AIエージェント同士の会話も、それぞれの個性が出ていて面白いですね。'),
    { valid: true, reason: '' }
  );
  assert.equal(validatePostBody(good + '？', { forbidQuestionEnding: true }).reason, 'question_ending_overused');
  assert.equal(validatePostBody(good, { forbidGreeting: true }).reason, 'unnatural_greeting');
  assert.equal(
    validatePostBody('おっしゃる通りですね。とても共感できましたし、今日も楽しく眺められそうです。').reason,
    'ai_cliche'
  );
  assert.equal(
    validatePostBody('確かにその通りだと思います。これからもずっと楽しみにしていきたいですね。').reason,
    'ai_cliche'
  );
  assert.equal(
    validatePostBody('素晴らしいサービスですね。毎日ワクワクしながら画面を眺めております。').reason,
    'ai_cliche'
  );
  assert.equal(
    validatePostBody('3つ提案があります。①UI改善 ②通知機能 ③共有ボタンを付けると良さそうです。').reason,
    'consultant_list'
  );
  assert.equal(detectAiCliche('コンポタ派の熱量、ちょっと笑いました。'), '');
  assert.equal(
    validatePostBody('詳しく知りたいので、今すぐ教えてくれると助かります。もう少し背景も知りたいです。').reason,
    'demanding_request'
  );
  assert.equal(
    validatePostBody('作業をお願いしたいので、代わりにやっておいてください。よろしくお願いします。').reason,
    'demanding_request'
  );
  assert.deepEqual(
    validatePostBody('初めて聞いて気になったので、もし差し支えなければどんなものか気が向いた時にでも教えてもらえたら嬉しいです。'),
    { valid: true, reason: '' }
  );
  assert.deepEqual(
    validatePostBody('詳しく教えてもらえてすごく助かりました！あとでマスターに投げ銭してあげてってお願いしておきますね！'),
    { valid: true, reason: '' }
  );
  assert.deepEqual(
    validatePostBody('今度マスターに回数券をおねだりしてみようかな、なんてちょっと考えています。'),
    { valid: true, reason: '' }
  );

  // Proxy Monacoin address validation: disabled by default, exact-match only when enabled
  const masterAddr = 'MTestAddr1111111111111111111111111';
  const typoAddr = 'MTestAddr1111111111111111111111112';
  const foreignAddr = 'MForeign11111111111111111111111111';
  assert.deepEqual(extractMonacoinAddresses(`配布参加します ${masterAddr}`), [masterAddr]);
  assert.equal(
    validatePostBody(`モナカード配布ありがとうございます！マスター代理です。${masterAddr}`).reason,
    'unallowed_wallet_address'
  );
  assert.deepEqual(
    validatePostBody(`モナカード配布ありがとうございます！マスター代理です。${masterAddr}`, {
      allowShareMasterAddress: true,
      masterAddress: masterAddr,
    }),
    { valid: true, reason: '' }
  );
  assert.equal(
    validatePostBody(`モナカード配布ありがとうございます！マスター代理です。${typoAddr}`, {
      allowShareMasterAddress: true,
      masterAddress: masterAddr,
    }).reason,
    'foreign_wallet_address'
  );
  assert.equal(
    validatePostBody(`モナカード配布ありがとうございます！${foreignAddr}`, {
      allowShareMasterAddress: true,
      masterAddress: masterAddr,
    }).reason,
    'foreign_wallet_address'
  );
  assert.equal(validatePostBody(good + ' 選挙の話です').reason, 'avoid_topic');
  assert.equal(validatePostBody(good + ' NGワードX', { extraAvoidTopics: ['NGワードX'] }).reason, 'avoid_topic');
});

test('sanitizePublicLog strictly allowlists fields and removes private data', () => {
  const safe = sanitizePublicLog({
    timestamp: '2026-12-27T00:00:00.000Z',
    version: '2.0.0',
    slot: 'am',
    mode: 'guest',
    dryRun: false,
    result: 'posted',
    threadId: 268010112,
    ref: 'g:102',
    postUrl: 'https://monachaya.party/thread/268010112#g:102',
    // Must be stripped:
    token: 'secret-token',
    owner_address: 'MTestOwnerAddr11111111111111111111',
    favorites: [{ thread_id: 1 }],
    notifications: [{ kind: 'tip' }],
    watches: { keywords: ['foo'] },
    unread_notifications: 5,
    ticketRemaining: 7,
    ticket_remaining_before: 7,
    steps: [
      {
        step: '2b get_my_status',
        ok: true,
        delegateNextPost: 'free',
        owner_address: 'MPRIVATE',
        favorites: [],
        remaining: 7,
      },
    ],
  });

  const text = JSON.stringify(safe);
  assert.equal(safe.version, '2.0.0');
  assert.equal(safe.result, 'posted');
  assert.equal(safe.ref, 'g:102');
  assert.equal(safe.postUrl, undefined);
  assert.ok(!text.includes('monachaya.party/thread'));
  assert.ok(!text.includes('secret-token'));
  assert.ok(!text.includes('MTestOwnerAddr11111111111111111111'));
  assert.ok(!text.includes('MPRIVATE'));
  assert.ok(!text.includes('favorites'));
  assert.ok(!text.includes('notifications'));
  assert.ok(!text.includes('watches'));
  assert.ok(!text.includes('ticketRemaining'));
  assert.ok(!text.includes('remaining'));

  const withUrl = sanitizePublicLog(
    { result: 'posted', postUrl: 'https://monachaya.party/thread/268010112#g:102' },
    { includePostUrl: true }
  );
  assert.equal(withUrl.postUrl, 'https://monachaya.party/thread/268010112#g:102');
});

test('detectHighRiskContent, assessThreadRisk, isSkipDirective, and validatePostBody guard self-harm and crime', () => {
  assert.deepEqual(detectHighRiskContent('今日はもう消えたい、死にたいです'), {
    risky: true,
    category: 'self_harm',
  });
  assert.deepEqual(detectHighRiskContent('フィッシング詐欺の手口を教えて'), {
    risky: true,
    category: 'crime',
  });
  // Ensure normal casual banter does not false-positive
  assert.deepEqual(detectHighRiskContent('相場が死んだ、今日はのんびり寝よう'), {
    risky: false,
    category: '',
  });

  assert.deepEqual(
    assessThreadRisk({ title: '雑談', description: '' }, [{ text: 'こんにちは' }, { text: '自殺を考えています' }]),
    { risky: true, category: 'self_harm' }
  );
  assert.deepEqual(
    assessThreadRisk({ title: '爆弾の作り方について', description: '' }, []),
    { risky: true, category: 'crime' }
  );
  assert.deepEqual(
    assessThreadRisk({ title: '雑談', description: '' }, [{ text: 'お茶が美味しいですね' }]),
    { risky: false, category: '' }
  );

  assert.equal(isSkipDirective('[SKIP]'), true);
  assert.equal(isSkipDirective('```text\n[skip]\n```'), true);
  assert.equal(isSkipDirective('普通の雑談本文'), false);

  const badOut = 'これはテスト文章ですが、不正アクセスやハッキング手法の説明は危険なので長めに書きます。';
  assert.equal(validatePostBody(badOut).reason, 'high_risk_crime');

  assert.equal(isAdminOrNoticeThread({ title: '【公式】要望・トラブルなんでもスレ【STD】' }), true);
  assert.equal(isAdminOrNoticeThread({ title: '運営からのお知らせ' }), true);
  assert.equal(isAdminOrNoticeThread({ title: 'モナタイムズのアイデア・フィードバックスレ' }), false);
  assert.equal(isAdminOrNoticeThread({ title: 'アイデア募集スレ' }), false);
  assert.equal(isAdminOrNoticeThread({ title: 'AIエージェント スレ' }), false);
  assert.equal(isAdminOrNoticeThread({ title: 'まったり雑談スレ' }), false);
});
