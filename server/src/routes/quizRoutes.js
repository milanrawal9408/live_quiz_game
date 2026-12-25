import express from 'express';
import mongoose from 'mongoose';
import { Quiz } from '../db/models/Quiz.js';

export function createQuizRouter({ engine, stateStore }) {
  const router = express.Router();

  router.get('/health', (_req, res) => {
    res.json({
      ok: true,
      storeMode: stateStore.mode,
      dbReadyState: mongoose.connection.readyState,
      serverNow: Date.now()
    });
  });

  router.get('/quizzes', async (_req, res, next) => {
    try {
      const quizzes = await Quiz.find(
        {},
        'code title description scheduledFor status activeQuestionIndex questionDurationMs graceMs questions'
      )
        .sort({ createdAt: -1 })
        .lean();

      res.json({
        ok: true,
        quizzes: quizzes.map((q) => ({
          quizId: String(q._id),
          code: q.code,
          title: q.title,
          description: q.description,
          scheduledFor: q.scheduledFor,
          status: q.status,
          activeQuestionIndex: q.activeQuestionIndex,
          totalQuestions: q.questions?.length || 0,
          questionDurationMs: q.questionDurationMs,
          graceMs: q.graceMs
        }))
      });
    } catch (err) {
      next(err);
    }
  });

  router.get('/quizzes/:code', async (req, res, next) => {
    try {
      const code = String(req.params.code || '').trim().toUpperCase();
      const quiz = await Quiz.findOne({ code }).lean();
      if (!quiz) {
        return res.status(404).json({ ok: false, code: 'QUIZ_NOT_FOUND', message: 'Quiz not found.' });
      }
      return res.json({
        ok: true,
        quiz: {
          quizId: String(quiz._id),
          code: quiz.code,
          title: quiz.title,
          description: quiz.description,
          scheduledFor: quiz.scheduledFor,
          status: quiz.status,
          activeQuestionIndex: quiz.activeQuestionIndex,
          totalQuestions: quiz.questions?.length || 0,
          questionDurationMs: quiz.questionDurationMs,
          graceMs: quiz.graceMs
        }
      });
    } catch (err) {
      return next(err);
    }
  });

  router.get('/quizzes/:code/leaderboard', async (req, res, next) => {
    try {
      const code = String(req.params.code || '').trim().toUpperCase();
      const quiz = await Quiz.findOne({ code }).lean();
      if (!quiz) {
        return res.status(404).json({ ok: false, code: 'QUIZ_NOT_FOUND', message: 'Quiz not found.' });
      }
      const docId = String(quiz._id);
      await engine._hydrateQuizPlayersIfNeeded(docId);
      const leaderboard = await stateStore.getLeaderboard(docId, 20);
      const playerId = req.query.playerId ? String(req.query.playerId) : null;
      const myRank = playerId ? await stateStore.getPlayerRank(docId, playerId) : null;

      return res.json({
        ok: true,
        quizId: docId,
        code: quiz.code,
        leaderboard,
        myRank
      });
    } catch (err) {
      return next(err);
    }
  });

  return router;
}
