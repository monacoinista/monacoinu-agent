import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  loadDailyState,
  saveDailyState,
  recordDailyPost,
  countDailyPosts,
} from '../src/state.mjs';

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'monacoinu-state-test-'));
  try {
    fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('loadDailyState handles missing, corrupt, and rolled-over date files', () => {
  withTempDir((dir) => {
    const file = path.join(dir, 'daily-state.json');
    assert.deepEqual(loadDailyState(file, '20261227'), { date: '20261227', posts: [] });

    fs.writeFileSync(file, '{not valid json', 'utf8');
    assert.deepEqual(loadDailyState(file, '20261227'), { date: '20261227', posts: [] });

    fs.writeFileSync(
      file,
      JSON.stringify({ date: '20261226', posts: [{ slot: 'am', ref: 'g:1', usedTicket: false }] }),
      'utf8'
    );
    assert.deepEqual(loadDailyState(file, '20261227'), { date: '20261227', posts: [] });
    assert.equal(loadDailyState(file, '20261226').posts.length, 1);
  });
});

test('saveDailyState, recordDailyPost deduplication, and countDailyPosts work cleanly', () => {
  withTempDir((dir) => {
    const file = path.join(dir, 'nested', 'daily-state.json');
    let state = loadDailyState(file, '20261227');
    state = recordDailyPost(state, { slot: 'am', threadId: 100, ref: 'g:1', usedTicket: false, role: 'short_react', stance: 'playful_tsukkomi', at: 't1' });
    // Duplicate slot should be ignored
    state = recordDailyPost(state, { slot: 'am', threadId: 100, ref: 'g:2', usedTicket: true, role: 'casual_note', stance: 'agree_point', at: 't2' });
    // Duplicate ref should be ignored
    state = recordDailyPost(state, { slot: 'pm', threadId: 100, ref: 'g:1', usedTicket: true, role: 'casual_note', stance: 'agree_point', at: 't3' });
    // Valid second slot
    state = recordDailyPost(state, { slot: 'pm', threadId: 100, ref: 'g:3', usedTicket: true, role: 'idea_hint', stance: 'gentle_counter', at: 't4' });

    saveDailyState(file, state);
    const loaded = loadDailyState(file, '20261227');
    assert.deepEqual(countDailyPosts(loaded), {
      total: 2,
      tickets: 1,
      slots: ['am', 'pm'],
      roles: ['short_react', 'idea_hint'],
      stances: ['playful_tsukkomi', 'gentle_counter'],
    });
  });
});
