import test from 'node:test';
import assert from 'node:assert/strict';
import { InMemoryStateStore } from '../src/state/InMemoryStateStore.js';

test('InMemoryStateStore enforces atomic single-answer claim', async () => {
  const store = new InMemoryStateStore();
  const attempts = await Promise.all([
    store.claimAnswerSlot('q1', 0, 'player-1'),
    store.claimAnswerSlot('q1', 0, 'player-1'),
    store.claimAnswerSlot('q1', 0, 'player-1')
  ]);

  assert.deepEqual(attempts, [true, false, false]);

  // Different question index is allowed
  const nextQ = await store.claimAnswerSlot('q1', 1, 'player-1');
  assert.equal(nextQ, true);

  // Release restores claimability
  await store.releaseAnswerSlot('q1', 0, 'player-1');
  const reclaimed = await store.claimAnswerSlot('q1', 0, 'player-1');
  assert.equal(reclaimed, true);
});

test('InMemoryStateStore ranks by score descending and responseMs ascending tie-breaker', async () => {
  const store = new InMemoryStateStore();
  await store.upsertPlayerScore('q1', {
    playerId: 'p1',
    name: 'SlowSameScore',
    score: 800,
    correctCount: 1,
    totalResponseMs: 3200
  });
  await store.upsertPlayerScore('q1', {
    playerId: 'p2',
    name: 'FastSameScore',
    score: 800,
    correctCount: 1,
    totalResponseMs: 1100
  });
  await store.upsertPlayerScore('q1', {
    playerId: 'p3',
    name: 'Leader',
    score: 950,
    correctCount: 1,
    totalResponseMs: 500
  });

  const lb = await store.getLeaderboard('q1', 10);
  assert.equal(lb.totalPlayers, 3);
  assert.deepEqual(
    lb.top.map((p) => p.playerId),
    ['p3', 'p2', 'p1']
  );

  const rankP1 = await store.getPlayerRank('q1', 'p1');
  assert.equal(rankP1.rank, 3);
});
