import crypto from 'node:crypto';
import { io as createClient } from 'socket.io-client';

const SERVER_URL = process.env.SERVER_URL || 'http://localhost:4000';
const QUIZ_CODE = process.env.QUIZ_CODE || '9PM-LIVE';
const HOST_SECRET = process.env.HOST_SECRET || 'host-9pm-secret';
const NUM_PLAYERS = Number.parseInt(process.argv[2] || process.env.PLAYERS || '100', 10);

function emitAck(socket, event, payload) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve({ ok: false, code: 'TIMEOUT' }), 10000);
    socket.emit(event, payload, (res) => {
      clearTimeout(timer);
      resolve(res || { ok: false, code: 'EMPTY' });
    });
  });
}

function waitForEvent(socket, event, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Timeout waiting for ${event}`)), timeoutMs);
    socket.once(event, (data) => {
      clearTimeout(timer);
      resolve(data);
    });
  });
}

function percentile(sorted, p) {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return sorted[idx];
}

async function main() {
  console.log(`\n[LoadTest] Connecting host + ${NUM_PLAYERS} concurrent players to ${SERVER_URL} (${QUIZ_CODE})...`);

  const host = createClient(SERVER_URL, { transports: ['websocket'] });
  await waitForEvent(host, 'connect');

  const hostJoin = await emitAck(host, 'host:join', {
    quizCode: QUIZ_CODE,
    hostSecret: HOST_SECRET
  });
  if (!hostJoin.ok) {
    throw new Error(`Host join failed: ${hostJoin.message}`);
  }
  const quizId = hostJoin.quiz.quizId;

  // Ensure quiz starts cleanly from LOBBY
  await emitAck(host, 'host:reset_quiz', { quizId, hostSecret: HOST_SECRET, clearPlayers: true });

  const players = [];
  for (let i = 0; i < NUM_PLAYERS; i++) {
    const sock = createClient(SERVER_URL, { transports: ['websocket'] });
    players.push({
      sock,
      playerId: crypto.randomUUID(),
      name: `LoadBot_${i + 1}`
    });
  }

  await Promise.all(players.map((p) => waitForEvent(p.sock, 'connect')));

  const joinStart = performance.now();
  const joinResults = await Promise.all(
    players.map((p) =>
      emitAck(p.sock, 'join_quiz', {
        quizCode: QUIZ_CODE,
        playerId: p.playerId,
        name: p.name
      })
    )
  );
  const joinDurationMs = Math.round(performance.now() - joinStart);
  const joinedOk = joinResults.filter((r) => r.ok).length;
  console.log(`[LoadTest] Joined ${joinedOk}/${NUM_PLAYERS} players in ${joinDurationMs}ms`);

  // Wait for question_started on all players when host starts Q1
  const qStartPromises = players.map((p) => waitForEvent(p.sock, 'question_started'));
  const lbPromises = players.map((p) => waitForEvent(p.sock, 'leaderboard_update', 20000));

  const startAck = await emitAck(host, 'host:start_quiz', { quizId, hostSecret: HOST_SECRET });
  if (!startAck.ok) {
    throw new Error(`host:start_quiz failed: ${startAck.message}`);
  }
  await Promise.all(qStartPromises);

  // Submit concurrent answers with slight jitter + duplicate probe on first 10 players
  const latencies = [];
  const answerResults = await Promise.all(
    players.map(async (p, idx) => {
      await new Promise((r) => setTimeout(r, (idx % 20) * 15));
      const t0 = performance.now();
      const res = await emitAck(p.sock, 'submit_answer', {
        quizId,
        playerId: p.playerId,
        questionIndex: 0,
        selectedOptionIndex: idx % 4
      });
      latencies.push(performance.now() - t0);
      return res;
    })
  );

  const dupProbes = await Promise.all(
    players.slice(0, Math.min(10, players.length)).map((p) =>
      emitAck(p.sock, 'submit_answer', {
        quizId,
        playerId: p.playerId,
        questionIndex: 0,
        selectedOptionIndex: 1
      })
    )
  );

  const accepted = answerResults.filter((r) => r.ok).length;
  const dupRejected = dupProbes.filter((r) => !r.ok && r.code === 'ALREADY_ANSWERED').length;

  latencies.sort((a, b) => a - b);
  console.log(
    `[LoadTest] Answers accepted: ${accepted}/${NUM_PLAYERS} | Duplicate probes blocked: ${dupRejected}/${dupProbes.length}`
  );
  console.log(
    `[LoadTest] Submit latency: p50=${percentile(latencies, 50).toFixed(1)}ms, p95=${percentile(
      latencies,
      95
    ).toFixed(1)}ms, max=${percentile(latencies, 100).toFixed(1)}ms`
  );

  // Rejoin verification for 5 players
  const rejoinProbes = await Promise.all(
    players.slice(0, Math.min(5, players.length)).map((p) =>
      emitAck(p.sock, 'rejoin_quiz', { quizCode: QUIZ_CODE, playerId: p.playerId })
    )
  );
  const rejoinedOk = rejoinProbes.filter((r) => r.ok && r.activeQuestion?.hasAnswered).length;
  console.log(`[LoadTest] Mid-question rejoin verified: ${rejoinedOk}/${rejoinProbes.length}`);

  const lbs = await Promise.all(lbPromises);
  console.log('[LoadTest] Leaderboard broadcast received by all clients. Top 5:');
  for (const row of lbs[0].top.slice(0, 5)) {
    console.log(`   #${row.rank} ${row.name}: ${row.score} pts`);
  }

  // Cleanup connections and reset quiz cleanly
  await emitAck(host, 'host:reset_quiz', { quizId, hostSecret: HOST_SECRET, clearPlayers: true });
  for (const p of players) p.sock.disconnect();
  host.disconnect();
  console.log('[LoadTest] Completed successfully.\n');
}

main().catch((err) => {
  console.error('[LoadTest] Failed:', err);
  process.exit(1);
});
