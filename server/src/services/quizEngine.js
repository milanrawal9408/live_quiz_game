import crypto from 'node:crypto';
import { Quiz } from '../db/models/Quiz.js';
import { Player } from '../db/models/Player.js';
import { Answer } from '../db/models/Answer.js';
import { evaluateAnswer } from './scoring.js';
import { BroadcastBatcher } from './batcher.js';

export function statusToPhase(status) {
  switch (status) {
    case 'QUESTION_ACTIVE':
      return 'question_active';
    case 'QUESTION_ENDED':
      return 'question_ended';
    case 'FINISHED':
      return 'finished';
    case 'LOBBY':
    default:
      return 'lobby';
  }
}

export function quizRoom(quizId) {
  return `quiz:${quizId}`;
}

export function hostRoom(quizId) {
  return `host:${quizId}`;
}

export class QuizEngine {
  constructor({ io, stateStore, config }) {
    this.io = io;
    this.stateStore = stateStore;
    this.config = config;
    this.batcher = new BroadcastBatcher(io, config.batchIntervalMs);
    this.questionTimers = new Map(); // quizId -> Timeout
    this.closingLocks = new Set(); // quizId currently closing a question
  }

  _clearTimer(quizId) {
    const key = String(quizId);
    const timer = this.questionTimers.get(key);
    if (timer) {
      clearTimeout(timer);
      this.questionTimers.delete(key);
    }
  }

  _scheduleQuestionEnd(quizId, questionIndex, delayMs) {
    const key = String(quizId);
    this._clearTimer(key);
    const safeDelay = Math.max(25, delayMs);
    const timer = setTimeout(() => {
      this.endActiveQuestion(key, { expectedQuestionIndex: questionIndex }).catch((err) => {
        console.error(`[QuizEngine] Auto-end question failed for ${key}:`, err);
      });
    }, safeDelay);
    if (typeof timer.unref === 'function') {
      timer.unref();
    }
    this.questionTimers.set(key, timer);
  }

  async _hydrateQuizPlayersIfNeeded(quizId) {
    const lb = await this.stateStore.getLeaderboard(quizId, 1);
    if (lb.totalPlayers > 0) return;

    const players = await Player.find({ quizId }).lean();
    for (const p of players) {
      await this.stateStore.upsertPlayerScore(quizId, {
        playerId: p.playerId,
        name: p.name,
        score: p.score,
        correctCount: p.correctCount,
        totalResponseMs: p.totalResponseMs,
        joinedAtMs: p.joinedAt ? new Date(p.joinedAt).getTime() : Date.now()
      });
    }
  }

  async _hydrateActiveQuestionIfNeeded(quiz) {
    const quizId = String(quiz._id);
    let active = await this.stateStore.getActiveQuestion(quizId);
    if (active) return active;

    if (quiz.activeQuestionIndex >= 0 && quiz.questions[quiz.activeQuestionIndex]) {
      const q = quiz.questions[quiz.activeQuestionIndex];
      active = {
        questionIndex: quiz.activeQuestionIndex,
        startedAt: quiz.questionStartedAt,
        expiresAt: quiz.questionExpiresAt,
        durationMs: quiz.questionDurationMs || this.config.questionDurationMs,
        graceMs: quiz.graceMs ?? this.config.answerGraceMs,
        correctOptionIndex: q.correctOptionIndex,
        optionCount: q.options.length,
        status: quiz.status
      };
      await this.stateStore.setActiveQuestion(quizId, active);
    }
    return active;
  }

  _isTimerActive(quiz) {
    if (!quiz || quiz.status !== 'QUESTION_ACTIVE') return false;
    return !quiz.questionExpiresAt || quiz.questionExpiresAt > Date.now();
  }

  async _buildFinalResults(quiz, docId) {
    const totalQuestions = quiz.questions.length;
    const fullLeaderboard = await this.stateStore.getLeaderboard(docId, 200);
    const enrichedTop = fullLeaderboard.top.map((entry) => ({
      ...entry,
      accuracy:
        totalQuestions > 0 ? Math.round(((entry.correctCount || 0) / totalQuestions) * 100) : 0
    }));
    const leaderboard = {
      top: enrichedTop,
      totalPlayers: fullLeaderboard.totalPlayers
    };
    const podium = enrichedTop.slice(0, 3);
    return { leaderboard, podium, totalQuestions };
  }

  _sanitizeQuestionForPlayers(quiz, questionIndex) {
    const q = quiz.questions[questionIndex];
    if (!q) return null;
    return {
      text: q.text,
      category: q.category,
      options: q.options
    };
  }

  async findQuiz({ quizId, quizCode }) {
    if (quizId) {
      return Quiz.findById(quizId);
    }
    if (quizCode) {
      return Quiz.findOne({ code: String(quizCode).trim().toUpperCase() });
    }
    return null;
  }

  async joinQuiz({ quizCode, quizId, playerId, name }) {
    const quiz = await this.findQuiz({ quizId, quizCode });
    if (!quiz) {
      return { ok: false, code: 'QUIZ_NOT_FOUND', message: 'Quiz room not found.' };
    }

    const cleanName = String(name || '').trim().slice(0, 32);
    if (!cleanName) {
      return { ok: false, code: 'INVALID_NAME', message: 'Please enter a valid nickname.' };
    }

    const resolvedPlayerId =
      typeof playerId === 'string' && playerId.trim().length >= 8
        ? playerId.trim().slice(0, 64)
        : crypto.randomUUID();

    const docId = String(quiz._id);
    const playerDoc = await Player.findOneAndUpdate(
      { quizId: quiz._id, playerId: resolvedPlayerId },
      {
        $set: {
          name: cleanName,
          connected: true,
          lastSeenAt: new Date()
        },
        $setOnInsert: {
          quizId: quiz._id,
          playerId: resolvedPlayerId,
          score: 0,
          correctCount: 0,
          totalResponseMs: 0,
          joinedAt: new Date()
        }
      },
      { upsert: true, new: true }
    );

    await this._hydrateQuizPlayersIfNeeded(docId);
    await this.stateStore.upsertPlayerScore(docId, {
      playerId: playerDoc.playerId,
      name: playerDoc.name,
      score: playerDoc.score,
      correctCount: playerDoc.correctCount,
      totalResponseMs: playerDoc.totalResponseMs,
      joinedAtMs: playerDoc.joinedAt ? new Date(playerDoc.joinedAt).getTime() : Date.now()
    });

    this.batcher.schedule(quizRoom(docId), 'lobby_update', async () => {
      const lb = await this.stateStore.getLeaderboard(docId, 10);
      return {
        quizId: docId,
        totalPlayers: lb.totalPlayers,
        recentPlayers: lb.top.slice(0, 8).map((p) => ({ playerId: p.playerId, name: p.name, score: p.score })),
        serverNow: Date.now()
      };
    });

    return this.buildPlayerSyncState(quiz, playerDoc);
  }

  async rejoinQuiz({ quizCode, quizId, playerId }) {
    if (!playerId) {
      return { ok: false, code: 'MISSING_PLAYER_ID', message: 'No reconnect token provided.' };
    }

    const quiz = await this.findQuiz({ quizId, quizCode });
    if (!quiz) {
      return { ok: false, code: 'QUIZ_NOT_FOUND', message: 'Quiz room not found.' };
    }

    const playerDoc = await Player.findOneAndUpdate(
      { quizId: quiz._id, playerId: String(playerId).trim() },
      { $set: { connected: true, lastSeenAt: new Date() } },
      { new: true }
    );

    if (!playerDoc) {
      return {
        ok: false,
        code: 'PLAYER_NOT_FOUND',
        message: 'Previous session not found for this quiz. Please join as a player.'
      };
    }

    const docId = String(quiz._id);
    await this._hydrateQuizPlayersIfNeeded(docId);
    await this.stateStore.upsertPlayerScore(docId, {
      playerId: playerDoc.playerId,
      name: playerDoc.name,
      score: playerDoc.score,
      correctCount: playerDoc.correctCount,
      totalResponseMs: playerDoc.totalResponseMs,
      joinedAtMs: playerDoc.joinedAt ? new Date(playerDoc.joinedAt).getTime() : Date.now()
    });

    return this.buildPlayerSyncState(quiz, playerDoc);
  }

  async buildPlayerSyncState(quiz, playerDoc) {
    const docId = String(quiz._id);

    // If an active question already passed its deadline (e.g. after server restart), finalize it first.
    if (quiz.status === 'QUESTION_ACTIVE' && quiz.questionExpiresAt) {
      const graceMs = quiz.graceMs ?? this.config.answerGraceMs;
      if (Date.now() > quiz.questionExpiresAt + graceMs) {
        await this.endActiveQuestion(docId, { expectedQuestionIndex: quiz.activeQuestionIndex });
        quiz = await Quiz.findById(docId);
      } else {
        await this._hydrateActiveQuestionIfNeeded(quiz);
        if (!this.questionTimers.has(docId)) {
          this._scheduleQuestionEnd(
            docId,
            quiz.activeQuestionIndex,
            quiz.questionExpiresAt + graceMs - Date.now() + 25
          );
        }
      }
    }

    const [leaderboard, rankInfo] = await Promise.all([
      this.stateStore.getLeaderboard(docId, quiz.status === 'FINISHED' ? 200 : 15),
      this.stateStore.getPlayerRank(docId, playerDoc.playerId)
    ]);

    const now = Date.now();
    const totalQuestions = quiz.questions.length;
    let activeQuestion = null;
    let lastQuestionResult = null;
    let finalResults = null;

    if (quiz.status === 'QUESTION_ACTIVE' && quiz.activeQuestionIndex >= 0) {
      const existingAnswer = await Answer.findOne({
        quizId: quiz._id,
        questionIndex: quiz.activeQuestionIndex,
        playerId: playerDoc.playerId
      }).lean();

      activeQuestion = {
        questionIndex: quiz.activeQuestionIndex,
        totalQuestions,
        question: this._sanitizeQuestionForPlayers(quiz, quiz.activeQuestionIndex),
        startedAt: quiz.questionStartedAt,
        expiresAt: quiz.questionExpiresAt,
        durationMs: quiz.questionDurationMs || this.config.questionDurationMs,
        graceMs: quiz.graceMs ?? this.config.answerGraceMs,
        remainingMs: Math.max(0, (quiz.questionExpiresAt || now) - now),
        serverNow: now,
        hasAnswered: Boolean(existingAnswer),
        selectedOptionIndex: existingAnswer ? existingAnswer.selectedOptionIndex : null
      };
    } else if (
      (quiz.status === 'QUESTION_ENDED' || quiz.status === 'FINISHED') &&
      quiz.activeQuestionIndex >= 0 &&
      quiz.questions[quiz.activeQuestionIndex]
    ) {
      const q = quiz.questions[quiz.activeQuestionIndex];
      const [{ distribution, totalVotes }, existingAnswer] = await Promise.all([
        this.stateStore.getOptionVotes(docId, quiz.activeQuestionIndex, q.options.length),
        Answer.findOne({
          quizId: quiz._id,
          questionIndex: quiz.activeQuestionIndex,
          playerId: playerDoc.playerId
        }).lean()
      ]);

      lastQuestionResult = {
        questionIndex: quiz.activeQuestionIndex,
        totalQuestions,
        question: this._sanitizeQuestionForPlayers(quiz, quiz.activeQuestionIndex),
        correctOptionIndex: q.correctOptionIndex,
        explanation: q.explanation || '',
        distribution,
        totalVotes,
        isLastQuestion: quiz.activeQuestionIndex >= totalQuestions - 1,
        yourAnswer: existingAnswer
          ? {
              selectedOptionIndex: existingAnswer.selectedOptionIndex,
              isCorrect: existingAnswer.isCorrect,
              points: existingAnswer.points,
              responseMs: existingAnswer.responseMs
            }
          : null
      };
    }

    const playerScore = rankInfo.score ?? playerDoc.score;
    const playerCorrectCount = rankInfo.correctCount ?? playerDoc.correctCount;
    const playerAccuracy =
      totalQuestions > 0 ? Math.round((playerCorrectCount / totalQuestions) * 100) : 0;

    let enrichedLeaderboard = leaderboard;
    if (quiz.status === 'FINISHED') {
      const built = await this._buildFinalResults(quiz, docId);
      enrichedLeaderboard = built.leaderboard;
      finalResults = {
        podium: built.podium,
        leaderboard: built.leaderboard,
        playerSummary: {
          score: playerScore,
          rank: rankInfo.rank,
          correctCount: playerCorrectCount,
          totalQuestions,
          accuracy: playerAccuracy,
          totalResponseMs: rankInfo.totalResponseMs ?? playerDoc.totalResponseMs,
          totalPlayers: rankInfo.totalPlayers
        }
      };
    }

    return {
      ok: true,
      serverNow: now,
      quiz: {
        quizId: docId,
        code: quiz.code,
        title: quiz.title,
        description: quiz.description,
        scheduledFor: quiz.scheduledFor,
        status: quiz.status,
        phase: statusToPhase(quiz.status),
        questionIndex: quiz.activeQuestionIndex,
        activeQuestionIndex: quiz.activeQuestionIndex,
        totalQuestions,
        questionDurationMs: quiz.questionDurationMs,
        graceMs: quiz.graceMs
      },
      player: {
        playerId: playerDoc.playerId,
        name: playerDoc.name,
        score: playerScore,
        correctCount: playerCorrectCount,
        accuracy: playerAccuracy,
        totalResponseMs: rankInfo.totalResponseMs ?? playerDoc.totalResponseMs,
        rank: rankInfo.rank,
        totalPlayers: rankInfo.totalPlayers
      },
      activeQuestion,
      lastQuestionResult,
      finalResults,
      leaderboard: {
        top: enrichedLeaderboard.top,
        totalPlayers: enrichedLeaderboard.totalPlayers,
        myRank: rankInfo.rank
      }
    };
  }

  async getHostState(quizId) {
    const quiz = await Quiz.findById(quizId);
    if (!quiz) {
      return { ok: false, code: 'QUIZ_NOT_FOUND', message: 'Quiz not found.' };
    }
    const docId = String(quiz._id);
    await this._hydrateQuizPlayersIfNeeded(docId);

    const [leaderboard, votes] = await Promise.all([
      this.stateStore.getLeaderboard(docId, quiz.status === 'FINISHED' ? 200 : 20),
      quiz.activeQuestionIndex >= 0 && quiz.questions[quiz.activeQuestionIndex]
        ? this.stateStore.getOptionVotes(
            docId,
            quiz.activeQuestionIndex,
            quiz.questions[quiz.activeQuestionIndex].options.length
          )
        : Promise.resolve({ distribution: [], totalVotes: 0 })
    ]);

    let finalResults = null;
    let resolvedLeaderboard = leaderboard;
    if (quiz.status === 'FINISHED') {
      const built = await this._buildFinalResults(quiz, docId);
      resolvedLeaderboard = built.leaderboard;
      finalResults = { podium: built.podium, leaderboard: built.leaderboard, totalQuestions: built.totalQuestions };
    }

    return {
      ok: true,
      serverNow: Date.now(),
      storeMode: this.stateStore.mode,
      quiz: {
        quizId: docId,
        code: quiz.code,
        title: quiz.title,
        description: quiz.description,
        scheduledFor: quiz.scheduledFor,
        status: quiz.status,
        phase: statusToPhase(quiz.status),
        questionIndex: quiz.activeQuestionIndex,
        activeQuestionIndex: quiz.activeQuestionIndex,
        questionStartedAt: quiz.questionStartedAt,
        questionExpiresAt: quiz.questionExpiresAt,
        questionDurationMs: quiz.questionDurationMs,
        graceMs: quiz.graceMs,
        questions: quiz.questions
      },
      distribution: votes.distribution,
      totalVotes: votes.totalVotes,
      leaderboard: resolvedLeaderboard,
      finalResults
    };
  }

  async startQuestion(quizId, requestedIndex = null) {
    const quiz = await Quiz.findById(quizId);
    if (!quiz) {
      return { ok: false, code: 'QUIZ_NOT_FOUND', message: 'Quiz not found.' };
    }

    if (quiz.status === 'QUESTION_ACTIVE') {
      return {
        ok: false,
        code: 'QUESTION_ALREADY_ACTIVE',
        message: 'End the current question before sending the next one.'
      };
    }

    if (quiz.status === 'FINISHED') {
      return {
        ok: false,
        code: 'QUIZ_FINISHED',
        message: 'Quiz has finished. Start a new quiz round to play again.'
      };
    }

    const nextIndex =
      requestedIndex !== null && requestedIndex !== undefined
        ? Number(requestedIndex)
        : quiz.activeQuestionIndex < 0
          ? 0
          : quiz.activeQuestionIndex + 1;

    if (!Number.isInteger(nextIndex) || nextIndex < 0 || nextIndex >= quiz.questions.length) {
      return {
        ok: false,
        code: 'NO_MORE_QUESTIONS',
        message: 'No more questions remaining in this quiz.'
      };
    }

    const docId = String(quiz._id);
    const durationMs = quiz.questionDurationMs || this.config.questionDurationMs;
    const graceMs = quiz.graceMs ?? this.config.answerGraceMs;
    const startedAt = Date.now();
    const expiresAt = startedAt + durationMs;
    const q = quiz.questions[nextIndex];

    quiz.status = 'QUESTION_ACTIVE';
    quiz.activeQuestionIndex = nextIndex;
    quiz.questionStartedAt = startedAt;
    quiz.questionExpiresAt = expiresAt;
    await quiz.save();

    await this.stateStore.setActiveQuestion(docId, {
      questionIndex: nextIndex,
      startedAt,
      expiresAt,
      durationMs,
      graceMs,
      correctOptionIndex: q.correctOptionIndex,
      optionCount: q.options.length,
      status: 'QUESTION_ACTIVE'
    });

    this._scheduleQuestionEnd(docId, nextIndex, durationMs + graceMs + 25);

    const playerPayload = {
      quizId: docId,
      code: quiz.code,
      phase: 'question_active',
      status: 'QUESTION_ACTIVE',
      questionIndex: nextIndex,
      totalQuestions: quiz.questions.length,
      question: this._sanitizeQuestionForPlayers(quiz, nextIndex),
      startedAt,
      expiresAt,
      durationMs,
      graceMs,
      serverNow: Date.now()
    };

    this.io.to(quizRoom(docId)).emit('question_started', playerPayload);
    this.io.to(hostRoom(docId)).emit('host:question_started', {
      ...playerPayload,
      correctOptionIndex: q.correctOptionIndex,
      distribution: new Array(q.options.length).fill(0),
      totalVotes: 0
    });

    return { ok: true, ...playerPayload };
  }

  async submitAnswer({ quizId, playerId, questionIndex, selectedOptionIndex }) {
    if (!quizId || !playerId) {
      return { ok: false, code: 'INVALID_SESSION', message: 'Join the quiz before answering.' };
    }

    const docId = String(quizId);
    let active = await this.stateStore.getActiveQuestion(docId);

    if (!active) {
      const quiz = await Quiz.findById(docId);
      if (!quiz) {
        return { ok: false, code: 'QUIZ_NOT_FOUND', message: 'Quiz not found.' };
      }
      active = await this._hydrateActiveQuestionIfNeeded(quiz);
    }

    if (!active || active.status !== 'QUESTION_ACTIVE') {
      return {
        ok: false,
        code: 'NO_ACTIVE_QUESTION',
        message: 'No active question is accepting answers right now.'
      };
    }

    if (Number(questionIndex) !== active.questionIndex) {
      return {
        ok: false,
        code: 'STALE_QUESTION',
        message: 'This question is no longer active.'
      };
    }

    const optIdx = Number(selectedOptionIndex);
    if (!Number.isInteger(optIdx) || optIdx < 0 || optIdx >= active.optionCount) {
      return { ok: false, code: 'INVALID_OPTION', message: 'Invalid option selected.' };
    }

    const serverReceivedAt = Date.now();
    const evaluation = evaluateAnswer({
      startedAt: active.startedAt,
      expiresAt: active.expiresAt,
      graceMs: active.graceMs ?? this.config.answerGraceMs,
      serverReceivedAt,
      selectedOptionIndex: optIdx,
      correctOptionIndex: active.correctOptionIndex
    });

    if (!evaluation.valid) {
      return {
        ok: false,
        code: evaluation.code,
        message: evaluation.message,
        serverNow: serverReceivedAt
      };
    }

    // Atomic single-answer lock in hot state
    const claimed = await this.stateStore.claimAnswerSlot(docId, active.questionIndex, playerId, 3600);
    if (!claimed) {
      return {
        ok: false,
        code: 'ALREADY_ANSWERED',
        message: 'You have already submitted an answer for this question.'
      };
    }

    try {
      await Answer.create({
        quizId: docId,
        questionIndex: active.questionIndex,
        playerId,
        selectedOptionIndex: optIdx,
        isCorrect: evaluation.isCorrect,
        points: evaluation.points,
        responseMs: evaluation.responseMs,
        submittedAt: serverReceivedAt
      });
    } catch (err) {
      if (err?.code === 11000) {
        return {
          ok: false,
          code: 'ALREADY_ANSWERED',
          message: 'You have already submitted an answer for this question.'
        };
      }
      await this.stateStore.releaseAnswerSlot(docId, active.questionIndex, playerId);
      throw err;
    }

    const [, updatedPlayer] = await Promise.all([
      Player.findOneAndUpdate(
        { quizId: docId, playerId },
        {
          $inc: {
            score: evaluation.points,
            correctCount: evaluation.isCorrect ? 1 : 0,
            totalResponseMs: evaluation.responseMs
          },
          $set: { lastSeenAt: new Date() }
        },
        { new: true }
      ),
      this.stateStore.incrementPlayerScore(
        docId,
        playerId,
        evaluation.points,
        evaluation.responseMs,
        evaluation.isCorrect
      )
    ]);

    if (!updatedPlayer) {
      const playerDoc = await Player.findOne({ quizId: docId, playerId }).lean();
      if (playerDoc) {
        await this.stateStore.upsertPlayerScore(docId, {
          playerId: playerDoc.playerId,
          name: playerDoc.name,
          score: playerDoc.score,
          correctCount: playerDoc.correctCount,
          totalResponseMs: playerDoc.totalResponseMs
        });
      }
    }

    await this.stateStore.recordOptionVote(
      docId,
      active.questionIndex,
      optIdx,
      active.optionCount
    );

    // Batched progress update for host & players
    this.batcher.schedule(hostRoom(docId), 'host:answer_progress', async () => {
      const votes = await this.stateStore.getOptionVotes(
        docId,
        active.questionIndex,
        active.optionCount
      );
      return {
        quizId: docId,
        questionIndex: active.questionIndex,
        distribution: votes.distribution,
        totalVotes: votes.totalVotes,
        serverNow: Date.now()
      };
    });

    this.batcher.schedule(quizRoom(docId), 'answer_count_update', async () => {
      const votes = await this.stateStore.getOptionVotes(
        docId,
        active.questionIndex,
        active.optionCount
      );
      return {
        quizId: docId,
        questionIndex: active.questionIndex,
        totalVotes: votes.totalVotes
      };
    });

    return {
      ok: true,
      accepted: true,
      questionIndex: active.questionIndex,
      selectedOptionIndex: optIdx,
      responseMs: evaluation.responseMs,
      serverReceivedAt
    };
  }

  async endActiveQuestion(quizId, { expectedQuestionIndex = null } = {}) {
    const docId = String(quizId);
    if (this.closingLocks.has(docId)) {
      return { ok: false, code: 'CLOSING_IN_PROGRESS' };
    }
    this.closingLocks.add(docId);

    try {
      this._clearTimer(docId);
      const quiz = await Quiz.findById(docId);
      if (!quiz) {
        return { ok: false, code: 'QUIZ_NOT_FOUND', message: 'Quiz not found.' };
      }

      if (quiz.status !== 'QUESTION_ACTIVE') {
        return { ok: false, code: 'NOT_ACTIVE', message: 'No active question to end.' };
      }

      if (
        expectedQuestionIndex !== null &&
        expectedQuestionIndex !== undefined &&
        quiz.activeQuestionIndex !== expectedQuestionIndex
      ) {
        return { ok: false, code: 'INDEX_MISMATCH' };
      }

      const qIndex = quiz.activeQuestionIndex;
      const q = quiz.questions[qIndex];
      const totalQuestions = quiz.questions.length;
      const isLastQuestion = qIndex >= totalQuestions - 1;

      quiz.status = 'QUESTION_ENDED';
      await quiz.save();
      await this.stateStore.updateQuestionStatus(docId, 'QUESTION_ENDED');

      const [{ distribution, totalVotes }, leaderboard, answers] = await Promise.all([
        this.stateStore.getOptionVotes(docId, qIndex, q.options.length),
        this.stateStore.getLeaderboard(docId, isLastQuestion ? 200 : 15),
        Answer.find({ quizId: quiz._id, questionIndex: qIndex }).lean()
      ]);

      const answerByPlayer = new Map(answers.map((a) => [a.playerId, a]));
      const now = Date.now();
      const endPayload = {
        quizId: docId,
        phase: 'question_ended',
        status: 'QUESTION_ENDED',
        questionIndex: qIndex,
        totalQuestions,
        question: this._sanitizeQuestionForPlayers(quiz, qIndex),
        correctOptionIndex: q.correctOptionIndex,
        explanation: q.explanation || '',
        distribution,
        totalVotes,
        isLastQuestion,
        serverNow: now
      };

      // Flush any pending answer count batch before final reveal
      await this.batcher.flush();

      this.io.to(quizRoom(docId)).emit('question_ended', endPayload);
      this.io.to(hostRoom(docId)).emit('host:question_ended', {
        ...endPayload,
        leaderboard
      });

      this.io.to(quizRoom(docId)).emit('leaderboard_update', {
        quizId: docId,
        questionIndex: qIndex,
        top: leaderboard.top,
        totalPlayers: leaderboard.totalPlayers,
        serverNow: now
      });

      // Push personalized rank + question outcome to connected players in the room
      const sockets = await this.io.in(quizRoom(docId)).fetchSockets();
      await Promise.all(
        sockets.map(async (sock) => {
          const pId = sock.data?.playerId;
          if (!pId) return;
          const rankInfo = await this.stateStore.getPlayerRank(docId, pId);
          const ans = answerByPlayer.get(pId);
          const accuracy =
            totalQuestions > 0 ? Math.round(((rankInfo.correctCount || 0) / totalQuestions) * 100) : 0;
          sock.emit('player_rank_update', {
            quizId: docId,
            questionIndex: qIndex,
            rank: rankInfo.rank,
            score: rankInfo.score,
            correctCount: rankInfo.correctCount,
            totalQuestions,
            accuracy,
            totalPlayers: rankInfo.totalPlayers,
            lastQuestionOutcome: ans
              ? {
                  answered: true,
                  selectedOptionIndex: ans.selectedOptionIndex,
                  isCorrect: ans.isCorrect,
                  points: ans.points,
                  responseMs: ans.responseMs
                }
              : {
                  answered: false,
                  selectedOptionIndex: null,
                  isCorrect: false,
                  points: 0,
                  responseMs: null
                }
          });
        })
      );

      if (isLastQuestion) {
        const finishedPayload = await this._finalizeQuiz(quiz, endPayload);
        return { ok: true, ...endPayload, leaderboard: finishedPayload.leaderboard, finalResults: finishedPayload };
      }

      return { ok: true, ...endPayload, leaderboard };
    } finally {
      this.closingLocks.delete(docId);
    }
  }

  async _finalizeQuiz(quiz, lastQuestionResult = null) {
    const docId = String(quiz._id);
    await this.batcher.flush();

    quiz.status = 'FINISHED';
    await quiz.save();
    await this.stateStore.updateQuestionStatus(docId, 'FINISHED');

    const { leaderboard, podium, totalQuestions } = await this._buildFinalResults(quiz, docId);
    const payload = {
      quizId: docId,
      code: quiz.code,
      title: quiz.title,
      phase: 'finished',
      status: 'FINISHED',
      questionIndex: quiz.activeQuestionIndex,
      totalQuestions,
      leaderboard,
      podium,
      lastQuestionResult,
      serverNow: Date.now()
    };

    this.io.to(quizRoom(docId)).emit('quiz_finished', payload);
    this.io.to(hostRoom(docId)).emit('host:quiz_finished', payload);

    return payload;
  }

  async finishQuiz(quizId) {
    const docId = String(quizId);
    let quiz = await Quiz.findById(docId);
    if (!quiz) {
      return { ok: false, code: 'QUIZ_NOT_FOUND', message: 'Quiz not found.' };
    }

    if (this._isTimerActive(quiz)) {
      return {
        ok: false,
        code: 'TIMER_ACTIVE',
        message: 'Wait for the current question timer to finish before finalizing results.'
      };
    }

    if (quiz.status === 'QUESTION_ACTIVE') {
      await this.endActiveQuestion(docId, { expectedQuestionIndex: quiz.activeQuestionIndex });
      quiz = await Quiz.findById(docId);
    }

    if (quiz.status === 'FINISHED') {
      const { leaderboard, podium, totalQuestions } = await this._buildFinalResults(quiz, docId);
      return {
        ok: true,
        quizId: docId,
        code: quiz.code,
        title: quiz.title,
        phase: 'finished',
        status: 'FINISHED',
        questionIndex: quiz.activeQuestionIndex,
        totalQuestions,
        leaderboard,
        podium,
        serverNow: Date.now()
      };
    }

    const isAtLastQuestion = quiz.activeQuestionIndex >= quiz.questions.length - 1;
    if (!isAtLastQuestion) {
      return {
        ok: false,
        code: 'QUIZ_NOT_AT_END',
        message: 'Final results are shown only after the final question timer finishes.'
      };
    }

    const payload = await this._finalizeQuiz(quiz);
    return { ok: true, ...payload };
  }

  async resetQuiz(quizId, { clearPlayers = false } = {}) {
    const docId = String(quizId);
    const quiz = await Quiz.findById(docId);
    if (!quiz) {
      return { ok: false, code: 'QUIZ_NOT_FOUND', message: 'Quiz not found.' };
    }

    if (this._isTimerActive(quiz)) {
      return {
        ok: false,
        code: 'TIMER_ACTIVE',
        message: 'Wait for the active question countdown to finish before resetting.'
      };
    }

    this._clearTimer(docId);

    quiz.status = 'LOBBY';
    quiz.activeQuestionIndex = -1;
    quiz.questionStartedAt = null;
    quiz.questionExpiresAt = null;
    await quiz.save();

    await Answer.deleteMany({ quizId: quiz._id });
    await this.stateStore.clearQuizHotState(docId);

    if (clearPlayers) {
      await Player.deleteMany({ quizId: quiz._id });
    } else {
      await Player.updateMany(
        { quizId: quiz._id },
        { $set: { score: 0, correctCount: 0, totalResponseMs: 0 } }
      );
      await this._hydrateQuizPlayersIfNeeded(docId);
    }

    const leaderboard = await this.stateStore.getLeaderboard(docId, 15);
    const payload = {
      quizId: docId,
      code: quiz.code,
      title: quiz.title,
      totalQuestions: quiz.questions.length,
      status: 'LOBBY',
      phase: 'lobby',
      questionIndex: -1,
      clearPlayers,
      leaderboard,
      serverNow: Date.now()
    };

    this.io.to(quizRoom(docId)).emit('quiz_reset', payload);
    this.io.to(hostRoom(docId)).emit('host:quiz_reset', payload);

    return { ok: true, ...payload };
  }

  async startNewQuiz(
    quizId,
    { targetQuizId = null, resetScores = true, autoStart = false, cycleNext = false } = {}
  ) {
    const docId = String(quizId);
    const quiz = await Quiz.findById(docId);
    if (!quiz) {
      return { ok: false, code: 'QUIZ_NOT_FOUND', message: 'Quiz not found.' };
    }

    if (this._isTimerActive(quiz) || quiz.status === 'QUESTION_ACTIVE') {
      return {
        ok: false,
        code: 'TIMER_ACTIVE',
        message: 'Wait for the active question countdown to finish before starting a new quiz.'
      };
    }

    if (quiz.status !== 'QUESTION_ENDED' && quiz.status !== 'FINISHED') {
      return {
        ok: false,
        code: 'INVALID_PHASE',
        message: 'Start a new quiz only after the current question countdown ends or the quiz finishes.'
      };
    }

    let destQuiz = quiz;
    if (targetQuizId && String(targetQuizId) !== docId) {
      destQuiz = await Quiz.findById(targetQuizId);
      if (!destQuiz) {
        return { ok: false, code: 'TARGET_QUIZ_NOT_FOUND', message: 'Selected next quiz was not found.' };
      }
    } else if (cycleNext) {
      const allQuizzes = await Quiz.find({}).sort({ createdAt: -1 }).lean();
      if (allQuizzes.length > 1) {
        const idx = allQuizzes.findIndex((q) => String(q._id) === docId);
        const nextIdx = idx >= 0 ? (idx + 1) % allQuizzes.length : 0;
        destQuiz = await Quiz.findById(allQuizzes[nextIdx]._id);
      }
    }

    const destId = String(destQuiz._id);
    this._clearTimer(docId);
    this._clearTimer(destId);

    if (destId !== docId) {
      quiz.status = 'LOBBY';
      quiz.activeQuestionIndex = -1;
      quiz.questionStartedAt = null;
      quiz.questionExpiresAt = null;
      await quiz.save();
      await Answer.deleteMany({ quizId: quiz._id });
      await this.stateStore.clearQuizHotState(docId);
    }

    destQuiz.status = 'LOBBY';
    destQuiz.activeQuestionIndex = -1;
    destQuiz.questionStartedAt = null;
    destQuiz.questionExpiresAt = null;
    await destQuiz.save();

    await Answer.deleteMany({ quizId: destQuiz._id });
    await this.stateStore.clearQuizHotState(destId);

    if (destId === docId) {
      if (resetScores) {
        await Player.updateMany(
          { quizId: destQuiz._id },
          { $set: { score: 0, correctCount: 0, totalResponseMs: 0 } }
        );
      }
      await this._hydrateQuizPlayersIfNeeded(destId);
    } else {
      const sourcePlayers = await Player.find({ quizId: quiz._id }).lean();
      if (resetScores) {
        await Player.updateMany(
          { quizId: destQuiz._id },
          { $set: { score: 0, correctCount: 0, totalResponseMs: 0 } }
        );
      }
      for (const p of sourcePlayers) {
        await Player.findOneAndUpdate(
          { quizId: destQuiz._id, playerId: p.playerId },
          {
            $set: {
              name: p.name,
              connected: p.connected,
              lastSeenAt: new Date(),
              score: resetScores ? 0 : p.score,
              correctCount: resetScores ? 0 : p.correctCount,
              totalResponseMs: resetScores ? 0 : p.totalResponseMs
            },
            $setOnInsert: {
              quizId: destQuiz._id,
              playerId: p.playerId,
              joinedAt: p.joinedAt || new Date()
            }
          },
          { upsert: true }
        );
      }
      await this._hydrateQuizPlayersIfNeeded(destId);

      // Move all connected player and host sockets cleanly to the new quiz room
      const [playerSockets, hostSockets] = await Promise.all([
        this.io.in(quizRoom(docId)).fetchSockets(),
        this.io.in(hostRoom(docId)).fetchSockets()
      ]);
      await Promise.all([
        ...playerSockets.map(async (sock) => {
          await sock.leave(quizRoom(docId));
          await sock.join(quizRoom(destId));
          sock.data.quizId = destId;
        }),
        ...hostSockets.map(async (sock) => {
          await sock.leave(hostRoom(docId));
          await sock.join(hostRoom(destId));
          sock.data.quizId = destId;
        })
      ]);
    }

    const leaderboard = await this.stateStore.getLeaderboard(destId, 50);
    const now = Date.now();
    const playerEventPayload = {
      quizId: destId,
      previousQuizId: docId,
      code: destQuiz.code,
      title: destQuiz.title,
      description: destQuiz.description,
      scheduledFor: destQuiz.scheduledFor,
      totalQuestions: destQuiz.questions.length,
      questionDurationMs: destQuiz.questionDurationMs,
      graceMs: destQuiz.graceMs,
      status: 'LOBBY',
      phase: 'lobby',
      questionIndex: -1,
      activeQuestionIndex: -1,
      resetScores,
      autoStart: Boolean(autoStart),
      clearPlayers: false,
      leaderboard,
      serverNow: now
    };

    const hostEventPayload = {
      ...playerEventPayload,
      storeMode: this.stateStore.mode,
      quiz: {
        quizId: destId,
        code: destQuiz.code,
        title: destQuiz.title,
        description: destQuiz.description,
        scheduledFor: destQuiz.scheduledFor,
        status: 'LOBBY',
        phase: 'lobby',
        questionIndex: -1,
        activeQuestionIndex: -1,
        questionStartedAt: null,
        questionExpiresAt: null,
        questionDurationMs: destQuiz.questionDurationMs,
        graceMs: destQuiz.graceMs,
        questions: destQuiz.questions
      },
      distribution: [],
      totalVotes: 0
    };

    this.io.to(quizRoom(destId)).emit('quiz_reset', playerEventPayload);
    this.io.to(quizRoom(destId)).emit('new_quiz_started', playerEventPayload);
    this.io.to(hostRoom(destId)).emit('host:quiz_reset', hostEventPayload);
    this.io.to(hostRoom(destId)).emit('host:new_quiz_started', hostEventPayload);

    const destSockets = await this.io.in(quizRoom(destId)).fetchSockets();
    await Promise.all(
      destSockets.map(async (sock) => {
        const pId = sock.data?.playerId;
        if (!pId) return;
        const rankInfo = await this.stateStore.getPlayerRank(destId, pId);
        const totalQuestions = destQuiz.questions.length;
        sock.emit('player_rank_update', {
          quizId: destId,
          questionIndex: -1,
          rank: rankInfo.rank,
          score: rankInfo.score,
          correctCount: rankInfo.correctCount,
          totalQuestions,
          accuracy:
            totalQuestions > 0 ? Math.round(((rankInfo.correctCount || 0) / totalQuestions) * 100) : 0,
          totalPlayers: rankInfo.totalPlayers,
          lastQuestionOutcome: null
        });
      })
    );

    if (autoStart) {
      const q1 = await this.startQuestion(destId, 0);
      return { ok: true, ...hostEventPayload, firstQuestion: q1 };
    }

    return { ok: true, ...hostEventPayload };
  }

  async markPlayerDisconnected(quizId, playerId) {
    if (!quizId || !playerId) return;
    await Player.updateOne({ quizId, playerId }, { $set: { connected: false, lastSeenAt: new Date() } });
  }

  shutdown() {
    for (const timer of this.questionTimers.values()) {
      clearTimeout(timer);
    }
    this.questionTimers.clear();
    this.batcher.stop();
  }
}
