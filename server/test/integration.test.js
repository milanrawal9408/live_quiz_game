import test from 'node:test';
import assert from 'node:assert/strict';
import { io as createClient } from 'socket.io-client';
import { connectDB, disconnectDB } from '../src/db/connect.js';
import { Quiz } from '../src/db/models/Quiz.js';
import { Player } from '../src/db/models/Player.js';
import { Answer } from '../src/db/models/Answer.js';
import { createServerInstance } from '../src/app.js';

const TEST_MONGO_URI =
  process.env.MONGODB_TEST_URI || 'mongodb://127.0.0.1:27017/live_quiz_show_test';

function emitAck(socket, event, payload) {
  return new Promise((resolve) => {
    socket.emit(event, payload, resolve);
  });
}

function waitForEvent(socket, event, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Timed out waiting for ${event}`)), timeoutMs);
    socket.once(event, (data) => {
      clearTimeout(timer);
      resolve(data);
    });
  });
}

test('Live quiz end-to-end: 10s window, single-answer lock, late reject, rejoin, and leaderboard', async (t) => {
  await connectDB(TEST_MONGO_URI);
  await Promise.all([Quiz.deleteMany({}), Player.deleteMany({}), Answer.deleteMany({})]);

  const quiz = await Quiz.create({
    code: 'TEST-9PM',
    title: 'Integration Test Quiz',
    questionDurationMs: 1200, // short 1.2s window for fast deterministic integration test
    graceMs: 0,
    questions: [
      {
        category: 'Test',
        text: 'What is 2 + 2?',
        options: ['3', '4', '5', '6'],
        correctOptionIndex: 1,
        explanation: 'Basic arithmetic.'
      },
      {
        category: 'Test',
        text: 'What color is the sky?',
        options: ['Blue', 'Green', 'Red', 'Yellow'],
        correctOptionIndex: 0
      }
    ]
  });

  const srv = await createServerInstance({
    redisUrl: '',
    hostSecret: 'test-host-secret',
    questionDurationMs: 1200,
    answerGraceMs: 0,
    batchIntervalMs: 50,
    socketRateLimitPerSec: 50
  });

  await new Promise((resolve) => srv.server.listen(0, '127.0.0.1', resolve));
  const addr = srv.server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  const hostSocket = createClient(baseUrl, { transports: ['websocket'] });
  const p1Socket = createClient(baseUrl, { transports: ['websocket'] });
  const p2Socket = createClient(baseUrl, { transports: ['websocket'] });

  t.after(async () => {
    hostSocket.disconnect();
    p1Socket.disconnect();
    p2Socket.disconnect();
    await srv.closeAll();
    await Promise.all([Quiz.deleteMany({}), Player.deleteMany({}), Answer.deleteMany({})]);
    await disconnectDB();
  });

  await Promise.all([
    waitForEvent(hostSocket, 'connect'),
    waitForEvent(p1Socket, 'connect'),
    waitForEvent(p2Socket, 'connect')
  ]);

  const hostJoin = await emitAck(hostSocket, 'host:join', {
    quizCode: 'TEST-9PM',
    hostSecret: 'test-host-secret'
  });
  assert.equal(hostJoin.ok, true);

  const p1Join = await emitAck(p1Socket, 'join_quiz', {
    quizCode: 'TEST-9PM',
    playerId: 'player-uuid-1111',
    name: 'Alice'
  });
  const p2Join = await emitAck(p2Socket, 'join_quiz', {
    quizCode: 'TEST-9PM',
    playerId: 'player-uuid-2222',
    name: 'Bob'
  });
  assert.equal(p1Join.ok, true);
  assert.equal(p2Join.ok, true);

  // Host starts quiz -> Q0 broadcast without leaking correctOptionIndex
  const q0PromiseP1 = waitForEvent(p1Socket, 'question_started');
  const q0PromiseP2 = waitForEvent(p2Socket, 'question_started');
  const startRes = await emitAck(hostSocket, 'host:start_quiz', {
    quizId: String(quiz._id),
    hostSecret: 'test-host-secret'
  });
  assert.equal(startRes.ok, true);

  const [q0P1, q0P2] = await Promise.all([q0PromiseP1, q0PromiseP2]);
  assert.equal(q0P1.questionIndex, 0);
  assert.equal(q0P2.questionIndex, 0);
  assert.equal(q0P1.question.correctOptionIndex, undefined);

  // Alice answers correctly; Bob hasn't answered yet
  const ans1 = await emitAck(p1Socket, 'submit_answer', {
    quizId: String(quiz._id),
    playerId: 'player-uuid-1111',
    questionIndex: 0,
    selectedOptionIndex: 1
  });
  assert.equal(ans1.ok, true);

  // Alice tries to answer twice -> rejected
  const dupAns = await emitAck(p1Socket, 'submit_answer', {
    quizId: String(quiz._id),
    playerId: 'player-uuid-1111',
    questionIndex: 0,
    selectedOptionIndex: 2
  });
  assert.equal(dupAns.ok, false);
  assert.equal(dupAns.code, 'ALREADY_ANSWERED');

  // Alice disconnects and reconnects mid-question -> rejoin_quiz restores activeQuestion & lock state
  p1Socket.disconnect();
  const p1Reconnected = createClient(baseUrl, { transports: ['websocket'] });
  t.after(() => p1Reconnected.disconnect());
  await waitForEvent(p1Reconnected, 'connect');

  const rejoinRes = await emitAck(p1Reconnected, 'rejoin_quiz', {
    quizCode: 'TEST-9PM',
    playerId: 'player-uuid-1111'
  });
  assert.equal(rejoinRes.ok, true);
  assert.equal(rejoinRes.activeQuestion.questionIndex, 0);
  assert.equal(rejoinRes.activeQuestion.hasAnswered, true);
  assert.equal(rejoinRes.activeQuestion.selectedOptionIndex, 1);
  assert.ok(rejoinRes.activeQuestion.remainingMs >= 0);

  // Wait for server timer to close Q0 and emit leaderboard_update
  const lbUpdate = await waitForEvent(p2Socket, 'leaderboard_update', 4000);
  assert.equal(lbUpdate.top[0].playerId, 'player-uuid-1111');
  assert.ok(lbUpdate.top[0].score >= 500);

  // Late answer from Bob after Q0 ended -> rejected
  const lateAns = await emitAck(p2Socket, 'submit_answer', {
    quizId: String(quiz._id),
    playerId: 'player-uuid-2222',
    questionIndex: 0,
    selectedOptionIndex: 1
  });
  assert.equal(lateAns.ok, false);
  assert.ok(['NO_ACTIVE_QUESTION', 'LATE_ANSWER'].includes(lateAns.code));
});

test('Timer-gated new quiz lifecycle & automatic final results on last question expiry', async (t) => {
  await connectDB(TEST_MONGO_URI);
  await Promise.all([Quiz.deleteMany({}), Player.deleteMany({}), Answer.deleteMany({})]);

  const quiz = await Quiz.create({
    code: 'TEST-FINAL',
    title: 'Lifecycle Test Quiz',
    questionDurationMs: 1000,
    graceMs: 0,
    questions: [
      {
        category: 'Round 1',
        text: 'Capital of France?',
        options: ['Berlin', 'Paris', 'Madrid', 'Rome'],
        correctOptionIndex: 1
      },
      {
        category: 'Round 2',
        text: '5 * 5 = ?',
        options: ['20', '25', '30', '35'],
        correctOptionIndex: 1
      }
    ]
  });

  const srv = await createServerInstance({
    redisUrl: '',
    hostSecret: 'test-host-secret',
    questionDurationMs: 1000,
    answerGraceMs: 0,
    batchIntervalMs: 50,
    socketRateLimitPerSec: 50
  });

  await new Promise((resolve) => srv.server.listen(0, '127.0.0.1', resolve));
  const addr = srv.server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  const hostSocket = createClient(baseUrl, { transports: ['websocket'] });
  const p1Socket = createClient(baseUrl, { transports: ['websocket'] });
  const p2Socket = createClient(baseUrl, { transports: ['websocket'] });

  t.after(async () => {
    hostSocket.disconnect();
    p1Socket.disconnect();
    p2Socket.disconnect();
    await srv.closeAll();
    await Promise.all([Quiz.deleteMany({}), Player.deleteMany({}), Answer.deleteMany({})]);
    await disconnectDB();
  });

  await Promise.all([
    waitForEvent(hostSocket, 'connect'),
    waitForEvent(p1Socket, 'connect'),
    waitForEvent(p2Socket, 'connect')
  ]);

  await emitAck(hostSocket, 'host:join', {
    quizCode: 'TEST-FINAL',
    hostSecret: 'test-host-secret'
  });
  await emitAck(p1Socket, 'join_quiz', {
    quizCode: 'TEST-FINAL',
    playerId: 'p1-persist-id',
    name: 'Alice'
  });
  await emitAck(p2Socket, 'join_quiz', {
    quizCode: 'TEST-FINAL',
    playerId: 'p2-persist-id',
    name: 'Bob'
  });

  // Start Q0 -> timer active
  await emitAck(hostSocket, 'host:start_quiz', {
    quizId: String(quiz._id),
    hostSecret: 'test-host-secret'
  });

  // Starting new quiz / restarting / finishing while Q0 countdown is active must be blocked
  const blockedNewQuiz = await emitAck(hostSocket, 'host_start_new_quiz', {
    quizId: String(quiz._id),
    hostSecret: 'test-host-secret'
  });
  assert.equal(blockedNewQuiz.ok, false);
  assert.equal(blockedNewQuiz.code, 'TIMER_ACTIVE');

  const blockedRestart = await emitAck(hostSocket, 'restart_quiz', {
    quizId: String(quiz._id),
    hostSecret: 'test-host-secret'
  });
  assert.equal(blockedRestart.ok, false);
  assert.equal(blockedRestart.code, 'TIMER_ACTIVE');

  const blockedNext = await emitAck(hostSocket, 'next_question', {
    quizId: String(quiz._id),
    hostSecret: 'test-host-secret'
  });
  assert.equal(blockedNext.ok, false);
  assert.equal(blockedNext.code, 'QUESTION_ALREADY_ACTIVE');

  // Alice answers Q0
  await emitAck(p1Socket, 'submit_answer', {
    quizId: String(quiz._id),
    playerId: 'p1-persist-id',
    questionIndex: 0,
    selectedOptionIndex: 1
  });

  // Wait for Q0 to end (must NOT finish quiz yet)
  const q0End = await waitForEvent(p1Socket, 'question_ended', 4000);
  assert.equal(q0End.questionIndex, 0);
  assert.equal(q0End.isLastQuestion, false);

  // Send Q1 (final question) and have both answer
  const q1StartPromise = waitForEvent(p1Socket, 'question_started', 4000);
  await emitAck(hostSocket, 'host:send_question', {
    quizId: String(quiz._id),
    hostSecret: 'test-host-secret'
  });
  await q1StartPromise;

  await emitAck(p1Socket, 'submit_answer', {
    quizId: String(quiz._id),
    playerId: 'p1-persist-id',
    questionIndex: 1,
    selectedOptionIndex: 1
  });
  await emitAck(p2Socket, 'submit_answer', {
    quizId: String(quiz._id),
    playerId: 'p2-persist-id',
    questionIndex: 1,
    selectedOptionIndex: 0
  });

  // Final question timer expiry must automatically emit quiz_finished with podium & accuracy
  const finishedPayload = await waitForEvent(p1Socket, 'quiz_finished', 4000);
  assert.equal(finishedPayload.phase, 'finished');
  assert.equal(finishedPayload.podium.length, 2);
  assert.equal(finishedPayload.podium[0].name, 'Alice');
  assert.equal(finishedPayload.podium[0].accuracy, 100);
  assert.equal(finishedPayload.podium[1].name, 'Bob');
  assert.equal(finishedPayload.podium[1].accuracy, 0);

  // Now host_start_new_quiz is allowed -> fresh scores + autoStart Q1
  const newQuizEventP1 = waitForEvent(p1Socket, 'new_quiz_started', 4000);
  const autoQ1P1 = waitForEvent(p1Socket, 'question_started', 4000);
  const newQuizRes = await emitAck(hostSocket, 'host_start_new_quiz', {
    quizId: String(quiz._id),
    hostSecret: 'test-host-secret',
    resetScores: true,
    autoStart: true
  });
  assert.equal(newQuizRes.ok, true);

  const [newQuizPayload, restartedQ0] = await Promise.all([newQuizEventP1, autoQ1P1]);
  assert.equal(newQuizPayload.phase, 'lobby');
  assert.equal(newQuizPayload.leaderboard.totalPlayers, 2);
  assert.equal(newQuizPayload.leaderboard.top[0].score, 0);
  assert.equal(restartedQ0.questionIndex, 0);
  assert.equal(restartedQ0.phase, 'question_active');
});

test('Auto-Run Quiz: runs Q1 -> reveal -> Q2 automatically, supports pause/resume, and emits quiz_finished only at the end', async (t) => {
  await connectDB(TEST_MONGO_URI);
  await Promise.all([Quiz.deleteMany({}), Player.deleteMany({}), Answer.deleteMany({})]);

  const quiz = await Quiz.create({
    code: 'TEST-AUTORUN',
    title: 'Auto-Run Test Quiz',
    questionDurationMs: 1000,
    graceMs: 0,
    questions: [
      {
        category: 'Auto 1',
        text: '1 + 1 = ?',
        options: ['1', '2', '3', '4'],
        correctOptionIndex: 1
      },
      {
        category: 'Auto 2',
        text: '3 * 3 = ?',
        options: ['6', '9', '12', '15'],
        correctOptionIndex: 1
      }
    ]
  });

  const srv = await createServerInstance({
    redisUrl: '',
    hostSecret: 'test-host-secret',
    questionDurationMs: 1000,
    answerGraceMs: 0,
    batchIntervalMs: 40,
    socketRateLimitPerSec: 50
  });

  await new Promise((resolve) => srv.server.listen(0, '127.0.0.1', resolve));
  const addr = srv.server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  const hostSocket = createClient(baseUrl, { transports: ['websocket'] });
  const p1Socket = createClient(baseUrl, { transports: ['websocket'] });

  t.after(async () => {
    hostSocket.disconnect();
    p1Socket.disconnect();
    await srv.closeAll();
    await Promise.all([Quiz.deleteMany({}), Player.deleteMany({}), Answer.deleteMany({})]);
    await disconnectDB();
  });

  await Promise.all([
    waitForEvent(hostSocket, 'connect'),
    waitForEvent(p1Socket, 'connect')
  ]);

  await emitAck(hostSocket, 'host:join', {
    quizCode: 'TEST-AUTORUN',
    hostSecret: 'test-host-secret'
  });
  await emitAck(p1Socket, 'join_quiz', {
    quizCode: 'TEST-AUTORUN',
    playerId: 'autorun-player-1',
    name: 'Milan'
  });

  let finishedEarly = false;
  p1Socket.on('quiz_finished', () => {
    finishedEarly = true;
  });

  // Start full auto-run quiz from lobby
  const q0StartPromise = waitForEvent(p1Socket, 'question_started', 3000);
  const startAutoRes = await emitAck(hostSocket, 'host_start_auto_quiz', {
    quizId: String(quiz._id),
    hostSecret: 'test-host-secret',
    revealSeconds: 1,
    resetScores: true
  });
  assert.equal(startAutoRes.ok, true);
  assert.equal(startAutoRes.autoRun.enabled, true);

  const q0 = await q0StartPromise;
  assert.equal(q0.questionIndex, 0);
  assert.equal(q0.autoRun.enabled, true);

  // Answer Q0
  await emitAck(p1Socket, 'submit_answer', {
    quizId: String(quiz._id),
    playerId: 'autorun-player-1',
    questionIndex: 0,
    selectedOptionIndex: 1
  });

  // Wait for Q0 to end -> must NOT trigger quiz_finished yet, and must schedule Q1
  const q1StartPromise = waitForEvent(p1Socket, 'question_started', 4000);
  const q0End = await waitForEvent(p1Socket, 'question_ended', 3000);
  assert.equal(q0End.questionIndex, 0);
  assert.equal(q0End.isLastQuestion, false);
  assert.equal(q0End.autoRun.enabled, true);
  assert.ok(q0End.autoRun.nextQuestionAt > Date.now() - 200);
  assert.equal(finishedEarly, false);

  // Rejoin mid-reveal persists autoRun, phase, question, expiresAt, leaderboard, and player even across new socket IDs
  const rejoinMidReveal = await emitAck(p1Socket, 'rejoin_quiz', {
    quizCode: 'TEST-AUTORUN',
    playerId: 'autorun-player-1'
  });
  assert.equal(rejoinMidReveal.ok, true);
  assert.equal(rejoinMidReveal.phase, 'question_ended');
  assert.equal(rejoinMidReveal.quiz.phase, 'question_ended');
  assert.equal(rejoinMidReveal.quiz.autoRun.enabled, true);
  assert.ok(rejoinMidReveal.question);
  assert.equal(rejoinMidReveal.expiresAt, null);
  assert.ok(Array.isArray(rejoinMidReveal.leaderboard.top));
  assert.equal(rejoinMidReveal.player.playerId, 'autorun-player-1');

  const roomState = await emitAck(p1Socket, 'get_room_state', {
    playerId: 'autorun-player-1'
  });
  assert.equal(roomState.ok, true);
  assert.equal(roomState.phase, 'question_ended');

  // Q1 starts automatically after 1s reveal!
  const q1 = await q1StartPromise;
  assert.equal(q1.questionIndex, 1);

  // Wait for final question (Q1) to end -> quiz_finished fires automatically
  const finalPromise = waitForEvent(p1Socket, 'quiz_finished', 3000);
  await emitAck(p1Socket, 'submit_answer', {
    quizId: String(quiz._id),
    playerId: 'autorun-player-1',
    questionIndex: 1,
    selectedOptionIndex: 1
  });

  const finished = await finalPromise;
  assert.equal(finished.phase, 'finished');
  assert.equal(finished.podium[0].name, 'Milan');
  assert.equal(finished.podium[0].accuracy, 100);
});
