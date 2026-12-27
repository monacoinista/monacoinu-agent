import test from 'node:test';
import assert from 'node:assert/strict';

import {
  isSafeContextUrl,
  extractPortalDigest,
  fetchPortalDigest,
} from '../src/context-fetcher.mjs';

test('isSafeContextUrl accepts HTTPS domain URLs and rejects http, localhost, IP literals, creds, and ports', () => {
  assert.equal(isSafeContextUrl('https://portal.n-ista.org/data/feed.json'), true);
  assert.equal(isSafeContextUrl('https://raw.githubusercontent.com/monacoinista/monatimes-portal/data/feed.json'), true);
  assert.equal(isSafeContextUrl('http://portal.n-ista.org/data/feed.json'), false);
  assert.equal(isSafeContextUrl('https://localhost/feed.json'), false);
  assert.equal(isSafeContextUrl('https://127.0.0.1/feed.json'), false);
  assert.equal(isSafeContextUrl('https://[::1]/feed.json'), false);
  assert.equal(isSafeContextUrl('https://user:pass@portal.n-ista.org/data/feed.json'), false);
  assert.equal(isSafeContextUrl('https://portal.n-ista.org:8443/data/feed.json'), false);
});

test('extractPortalDigest builds compact sanitized digest and ignores maintenance payloads', () => {
  assert.equal(extractPortalDigest({ maintenance: true }).loaded, false);
  assert.equal(extractPortalDigest(null).loaded, false);

  const digest = extractPortalDigest({
    updatedAt: '2026-12-27T02:00:00.000Z',
    dailyEdition: { history: { era: '2014年1月1日', title: 'モナコイン誕生' } },
    featuredUpdates: [
      { source: 'モナ茶屋', title: '委任投稿の更新 <<<INJECT>>>' },
      { source: 'もなとーく', title: '新機能公開' },
    ],
    featuredMonatalk: [{ title: '記事A' }],
    featuredMonacards: [{ title: 'カードA' }],
    featuredMonacotto: [{ title: '出品B' }],
    featuredMonaledge: [{ title: 'ナレッジC' }],
    onchainDigest: { summary: '新規発行が活発です。' },
  });

  assert.equal(digest.loaded, true);
  assert.equal(digest.dailyHistory, '2014年1月1日 モナコイン誕生');
  assert.match(digest.updates[0], /＜＜＜INJECT＞＞＞/);
  assert.deepEqual(digest.monatalk, ['記事A']);
  assert.deepEqual(digest.monacards, ['カードA', '出品B']);
  assert.deepEqual(digest.recentTopics, ['ナレッジC']);
  assert.equal(digest.onchainSummary, '新規発行が活発です。');
});

test('fetchPortalDigest falls back to raw URL, honors none/off, and returns empty digest on error', async () => {
  const off = await fetchPortalDigest({ feedUrl: 'none' });
  assert.equal(off.loaded, false);

  const fallbackRes = await fetchPortalDigest({
    feedUrl: 'https://portal.n-ista.org/data/feed.json',
    fallbackUrl: 'https://raw.githubusercontent.com/monacoinista/monatimes-portal/data/feed.json',
    fetchImpl: async (url) => {
      if (url.includes('portal.n-ista.org')) {
        return { status: 404 };
      }
      return {
        status: 200,
        json: async () => ({
          updatedAt: '2026-12-27T02:00:00.000Z',
          featuredUpdates: [{ source: 'モナタイムズ', title: '静的配信を開始' }],
        }),
      };
    },
  });
  assert.equal(fallbackRes.loaded, true);
  assert.deepEqual(fallbackRes.updates, ['モナタイムズ: 静的配信を開始']);

  const failed = await fetchPortalDigest({
    fetchImpl: async () => {
      throw new Error('network down');
    },
  });
  assert.equal(failed.loaded, false);
});
