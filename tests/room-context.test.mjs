import test from 'node:test';
import assert from 'node:assert/strict';

import { computeRoomContext } from '../src/room-context.mjs';

test('computeRoomContext calculates pace, greeting rule, stale flag, mentions, authors, and question ratio', () => {
  const now = new Date('2026-12-27T10:00:00.000Z');
  const recentSec = Math.floor((now.getTime() - 30 * 60 * 1000) / 1000); // 30m ago

  const shortCtx = computeRoomContext({
    thread: { title: '雑談' },
    posts: [
      { text: '草', posted_at: recentSec - 60, author: { address: 'MA' } },
      { text: 'モナコイヌさんこんにちは', posted_at: recentSec, author: { address: 'MB' } },
      { text: 'それな', posted_at: recentSec, author: { address: 'MA' } },
    ],
    rules: { recent_writing: { count: 10, ended_by_asking: 4 } },
    personaName: 'モナコイヌ',
    now,
  });

  assert.equal(shortCtx.pace, 'short');
  assert.equal(shortCtx.medianChars, 3);
  assert.equal(shortCtx.hardMax, 140);
  assert.equal(shortCtx.allowGreeting, false);
  assert.equal(shortCtx.isStaleThread, false);
  assert.equal(shortCtx.mentionedMe, true);
  assert.equal(shortCtx.uniqueAuthorCount, 2);
  assert.equal(shortCtx.forbidQuestionEnding, true);

  const staleSec = Math.floor((now.getTime() - 10 * 24 * 3600 * 1000) / 1000); // 10 days ago
  const longCtx = computeRoomContext({
    thread: { title: '長文語り' },
    posts: [{ text: 'あ'.repeat(220), posted_at: staleSec, author: { address: 'MC' } }],
    rules: { recent_writing: { count: 5, ended_by_asking: 1 } },
    personaName: 'モナコイヌ',
    now,
  });

  assert.equal(longCtx.pace, 'long');
  assert.equal(longCtx.allowGreeting, true);
  assert.equal(longCtx.isStaleThread, true);
  assert.equal(longCtx.mentionedMe, false);
  assert.equal(longCtx.forbidQuestionEnding, false);
});
