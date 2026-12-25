import { isValidHostSecret } from '../middleware/hostAuth.js';
import { SocketRateLimiter } from '../middleware/rateLimit.js';
import { hostRoom, quizRoom } from '../services/quizEngine.js';

function reply(ack, payload) {
  if (typeof ack === 'function') {
    ack(payload);
  }
}

export function registerSocketHandlers(io, engine, config) {
  const rateLimiter = new SocketRateLimiter(config.socketRateLimitPerSec);

  io.on('connection', (socket) => {
    const checkRate = (ack, cost = 1) => {
      if (!rateLimiter.consume(socket.id, cost)) {
        reply(ack, {
          ok: false,
          code: 'RATE_LIMITED',
          message: 'Too many actions too quickly. Please wait a moment.'
        });
        return false;
      }
      return true;
    };

    socket.on('join_quiz', async (payload = {}, ack) => {
      if (!checkRate(ack, 2)) return;
      try {
        const result = await engine.joinQuiz({
          quizCode: payload.quizCode,
          quizId: payload.quizId,
          playerId: payload.playerId,
          name: payload.name
        });

        if (!result.ok) {
          return reply(ack, result);
        }

        const room = quizRoom(result.quiz.quizId);
        await socket.join(room);
        socket.data.quizId = result.quiz.quizId;
        socket.data.playerId = result.player.playerId;
        socket.data.role = 'player';

        socket.emit('rejoin_state', result);
        return reply(ack, result);
      } catch (err) {
        console.error('[Socket] join_quiz error:', err);
        return reply(ack, { ok: false, code: 'SERVER_ERROR', message: 'Failed to join quiz.' });
      }
    });

    const handleRejoinOrSync = async (payload = {}, ack, eventName = 'rejoin_state') => {
      if (!checkRate(ack, 2)) return;
      try {
        const result = await engine.rejoinQuiz({
          quizCode: payload.quizCode,
          quizId: payload.quizId || socket.data.quizId,
          playerId: payload.playerId || socket.data.playerId
        });

        if (!result.ok) {
          return reply(ack, result);
        }

        const room = quizRoom(result.quiz.quizId);
        await socket.join(room);
        socket.data.quizId = result.quiz.quizId;
        socket.data.playerId = result.player.playerId;
        socket.data.role = 'player';

        socket.emit(eventName, result);
        return reply(ack, result);
      } catch (err) {
        console.error('[Socket] rejoin_quiz error:', err);
        return reply(ack, { ok: false, code: 'SERVER_ERROR', message: 'Failed to rejoin quiz.' });
      }
    };

    socket.on('rejoin_quiz', (payload = {}, ack) => handleRejoinOrSync(payload, ack, 'rejoin_state'));
    socket.on('get_room_state', (payload = {}, ack) => handleRejoinOrSync(payload, ack, 'room_state'));

    socket.on('submit_answer', async (payload = {}, ack) => {
      if (!checkRate(ack, 2)) return;
      try {
        const quizId = payload.quizId || socket.data.quizId;
        const playerId = payload.playerId || socket.data.playerId;

        const result = await engine.submitAnswer({
          quizId,
          playerId,
          questionIndex: payload.questionIndex,
          selectedOptionIndex: payload.selectedOptionIndex
        });

        return reply(ack, result);
      } catch (err) {
        console.error('[Socket] submit_answer error:', err);
        return reply(ack, { ok: false, code: 'SERVER_ERROR', message: 'Failed to submit answer.' });
      }
    });

    // Host Events
    socket.on('host:join', async (payload = {}, ack) => {
      if (!checkRate(ack, 2)) return;
      try {
        if (!isValidHostSecret(payload.hostSecret, config.hostSecret)) {
          return reply(ack, {
            ok: false,
            code: 'UNAUTHORIZED_HOST',
            message: 'Invalid host secret.'
          });
        }

        const quiz = await engine.findQuiz({ quizId: payload.quizId, quizCode: payload.quizCode });
        if (!quiz) {
          return reply(ack, { ok: false, code: 'QUIZ_NOT_FOUND', message: 'Quiz not found.' });
        }

        const docId = String(quiz._id);
        await socket.join(hostRoom(docId));
        await socket.join(quizRoom(docId));
        socket.data.quizId = docId;
        socket.data.role = 'host';

        const state = await engine.getHostState(docId);
        return reply(ack, state);
      } catch (err) {
        console.error('[Socket] host:join error:', err);
        return reply(ack, { ok: false, code: 'SERVER_ERROR', message: 'Failed to join host room.' });
      }
    });

    const requireAuthorizedHost = (payload, ack) => {
      if (!isValidHostSecret(payload?.hostSecret, config.hostSecret)) {
        reply(ack, {
          ok: false,
          code: 'UNAUTHORIZED_HOST',
          message: 'Invalid host secret.'
        });
        return false;
      }
      return true;
    };

    const handleStartNewQuiz = async (payload = {}, ack) => {
      if (!checkRate(ack, 2)) return;
      try {
        if (!requireAuthorizedHost(payload, ack)) return;
        const quizId = payload.quizId || socket.data.quizId;
        const result = await engine.startNewQuiz(quizId, {
          targetQuizId: payload.targetQuizId || null,
          resetScores: payload.resetScores !== undefined ? Boolean(payload.resetScores) : true,
          autoStart: Boolean(payload.autoStart),
          autoRun: Boolean(payload.autoRun),
          revealSeconds: payload.revealSeconds,
          cycleNext: Boolean(payload.cycleNext)
        });
        return reply(ack, result);
      } catch (err) {
        console.error('[Socket] host_start_new_quiz error:', err);
        return reply(ack, { ok: false, code: 'SERVER_ERROR', message: 'Failed to start new quiz.' });
      }
    };

    socket.on('host_start_auto_quiz', async (payload = {}, ack) => {
      if (!checkRate(ack, 2)) return;
      try {
        if (!requireAuthorizedHost(payload, ack)) return;
        const quizId = payload.quizId || socket.data.quizId;
        const result = await engine.startAutoQuiz(quizId, {
          targetQuizId: payload.targetQuizId || null,
          resetScores: payload.resetScores !== undefined ? Boolean(payload.resetScores) : true,
          revealSeconds: payload.revealSeconds ?? 4,
          cycleNext: Boolean(payload.cycleNext)
        });
        return reply(ack, result);
      } catch (err) {
        console.error('[Socket] host_start_auto_quiz error:', err);
        return reply(ack, { ok: false, code: 'SERVER_ERROR', message: 'Failed to start auto quiz.' });
      }
    });

    socket.on('host_set_auto_run', async (payload = {}, ack) => {
      if (!checkRate(ack, 2)) return;
      try {
        if (!requireAuthorizedHost(payload, ack)) return;
        const quizId = payload.quizId || socket.data.quizId;
        const result = await engine.setAutoRun(quizId, {
          enabled: payload.enabled,
          revealSeconds: payload.revealSeconds
        });
        return reply(ack, result);
      } catch (err) {
        console.error('[Socket] host_set_auto_run error:', err);
        return reply(ack, { ok: false, code: 'SERVER_ERROR', message: 'Failed to update auto-run.' });
      }
    });

    socket.on('host_stop_autorun', async (payload = {}, ack) => {
      if (!checkRate(ack, 2)) return;
      try {
        if (!requireAuthorizedHost(payload, ack)) return;
        const quizId = payload.quizId || socket.data.quizId;
        const result = await engine.setAutoRun(quizId, { enabled: false });
        return reply(ack, result);
      } catch (err) {
        console.error('[Socket] host_stop_autorun error:', err);
        return reply(ack, { ok: false, code: 'SERVER_ERROR', message: 'Failed to stop auto-run.' });
      }
    });

    socket.on('host:start_quiz', async (payload = {}, ack) => {
      if (!checkRate(ack, 2)) return;
      try {
        if (!requireAuthorizedHost(payload, ack)) return;
        const quizId = payload.quizId || socket.data.quizId;
        const result = await engine.startQuestion(quizId, 0);
        return reply(ack, result);
      } catch (err) {
        console.error('[Socket] host:start_quiz error:', err);
        return reply(ack, { ok: false, code: 'SERVER_ERROR', message: 'Failed to start quiz.' });
      }
    });

    const handleSendQuestion = async (payload = {}, ack) => {
      if (!checkRate(ack, 2)) return;
      try {
        if (!requireAuthorizedHost(payload, ack)) return;
        const quizId = payload.quizId || socket.data.quizId;
        const result = await engine.startQuestion(quizId, payload.questionIndex);
        return reply(ack, result);
      } catch (err) {
        console.error('[Socket] host:send_question error:', err);
        return reply(ack, { ok: false, code: 'SERVER_ERROR', message: 'Failed to send question.' });
      }
    };

    socket.on('host:send_question', handleSendQuestion);
    socket.on('next_question', handleSendQuestion);

    socket.on('host:end_question', async (payload = {}, ack) => {
      if (!checkRate(ack, 2)) return;
      try {
        if (!requireAuthorizedHost(payload, ack)) return;
        const quizId = payload.quizId || socket.data.quizId;
        const result = await engine.endActiveQuestion(quizId);
        return reply(ack, result);
      } catch (err) {
        console.error('[Socket] host:end_question error:', err);
        return reply(ack, { ok: false, code: 'SERVER_ERROR', message: 'Failed to end question.' });
      }
    });

    socket.on('host:finish_quiz', async (payload = {}, ack) => {
      if (!checkRate(ack, 2)) return;
      try {
        if (!requireAuthorizedHost(payload, ack)) return;
        const quizId = payload.quizId || socket.data.quizId;
        const result = await engine.finishQuiz(quizId);
        return reply(ack, result);
      } catch (err) {
        console.error('[Socket] host:finish_quiz error:', err);
        return reply(ack, { ok: false, code: 'SERVER_ERROR', message: 'Failed to finish quiz.' });
      }
    });

    const handleResetQuiz = async (payload = {}, ack) => {
      if (!checkRate(ack, 2)) return;
      try {
        if (!requireAuthorizedHost(payload, ack)) return;
        const quizId = payload.quizId || socket.data.quizId;
        const result = await engine.resetQuiz(quizId, { clearPlayers: Boolean(payload.clearPlayers) });
        return reply(ack, result);
      } catch (err) {
        console.error('[Socket] host:reset_quiz error:', err);
        return reply(ack, { ok: false, code: 'SERVER_ERROR', message: 'Failed to reset quiz.' });
      }
    };

    socket.on('host:reset_quiz', handleResetQuiz);
    socket.on('restart_quiz', handleResetQuiz);

    socket.on('host_start_new_quiz', handleStartNewQuiz);
    socket.on('start_next_quiz', handleStartNewQuiz);

    socket.on('disconnect', () => {
      rateLimiter.remove(socket.id);
      if (socket.data.role === 'player' && socket.data.quizId && socket.data.playerId) {
        engine.markPlayerDisconnected(socket.data.quizId, socket.data.playerId).catch(() => {});
      }
    });
  });
}
