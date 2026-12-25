import test from 'node:test';
import assert from 'node:assert/strict';
import { BASE_CORRECT_POINTS, MAX_SPEED_BONUS, evaluateAnswer } from '../src/services/scoring.js';

test('evaluateAnswer awards speed + accuracy points inside 10s window', () => {
  const startedAt = 1_000_000;
  const expiresAt = startedAt + 10_000;

  const instant = evaluateAnswer({
    startedAt,
    expiresAt,
    graceMs: 0,
    serverReceivedAt: startedAt,
    selectedOptionIndex: 2,
    correctOptionIndex: 2
  });
  assert.equal(instant.valid, true);
  assert.equal(instant.isCorrect, true);
  assert.equal(instant.points, BASE_CORRECT_POINTS + MAX_SPEED_BONUS);

  const midpoint = evaluateAnswer({
    startedAt,
    expiresAt,
    graceMs: 0,
    serverReceivedAt: startedAt + 5_000,
    selectedOptionIndex: 2,
    correctOptionIndex: 2
  });
  assert.equal(midpoint.valid, true);
  assert.equal(midpoint.points, BASE_CORRECT_POINTS + MAX_SPEED_BONUS / 2);

  const wrong = evaluateAnswer({
    startedAt,
    expiresAt,
    graceMs: 0,
    serverReceivedAt: startedAt + 1_000,
    selectedOptionIndex: 0,
    correctOptionIndex: 2
  });
  assert.equal(wrong.valid, true);
  assert.equal(wrong.isCorrect, false);
  assert.equal(wrong.points, 0);
});

test('evaluateAnswer rejects late answers and respects optional graceMs', () => {
  const startedAt = 2_000_000;
  const expiresAt = startedAt + 10_000;

  const strictLate = evaluateAnswer({
    startedAt,
    expiresAt,
    graceMs: 0,
    serverReceivedAt: expiresAt + 1,
    selectedOptionIndex: 1,
    correctOptionIndex: 1
  });
  assert.equal(strictLate.valid, false);
  assert.equal(strictLate.code, 'LATE_ANSWER');

  const withinGrace = evaluateAnswer({
    startedAt,
    expiresAt,
    graceMs: 250,
    serverReceivedAt: expiresAt + 150,
    selectedOptionIndex: 1,
    correctOptionIndex: 1
  });
  assert.equal(withinGrace.valid, true);
  assert.equal(withinGrace.isCorrect, true);
  assert.equal(withinGrace.points, BASE_CORRECT_POINTS); // clamped at expiresAt => 0 speed bonus

  const pastGrace = evaluateAnswer({
    startedAt,
    expiresAt,
    graceMs: 250,
    serverReceivedAt: expiresAt + 251,
    selectedOptionIndex: 1,
    correctOptionIndex: 1
  });
  assert.equal(pastGrace.valid, false);
  assert.equal(pastGrace.code, 'LATE_ANSWER');
});
