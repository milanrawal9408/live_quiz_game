import express from 'express';
import { Quiz } from '../db/models/Quiz.js';
import { requireHostAuth } from '../middleware/hostAuth.js';
import { env } from '../config/env.js';

export function createHostRouter({ engine, config = env }) {
  const router = express.Router();
  router.use(requireHostAuth(config.hostSecret));

  router.post('/verify', (_req, res) => {
    res.json({ ok: true, message: 'Host authenticated.' });
  });

  router.get('/quizzes', async (_req, res, next) => {
    try {
      const quizzes = await Quiz.find({}).sort({ createdAt: -1 }).lean();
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
          questionDurationMs: q.questionDurationMs,
          graceMs: q.graceMs,
          questions: q.questions
        }))
      });
    } catch (err) {
      next(err);
    }
  });

  router.get('/quizzes/:quizId/state', async (req, res, next) => {
    try {
      const state = await engine.getHostState(req.params.quizId);
      if (!state.ok) {
        return res.status(404).json(state);
      }
      return res.json(state);
    } catch (err) {
      return next(err);
    }
  });

  router.post('/quizzes', async (req, res, next) => {
    try {
      const { code, title, description, scheduledFor, questionDurationMs, graceMs, questions } =
        req.body || {};

      const cleanCode = String(code || '').trim().toUpperCase();
      const cleanTitle = String(title || '').trim();
      if (!cleanCode || !cleanTitle || !Array.isArray(questions) || questions.length === 0) {
        return res.status(400).json({
          ok: false,
          code: 'INVALID_PAYLOAD',
          message: 'code, title, and at least one question are required.'
        });
      }

      const normalizedQuestions = questions.map((q, idx) => {
        if (
          !q?.text ||
          !Array.isArray(q.options) ||
          q.options.length < 2 ||
          !Number.isInteger(q.correctOptionIndex) ||
          q.correctOptionIndex < 0 ||
          q.correctOptionIndex >= q.options.length
        ) {
          throw new Error(`Invalid question format at index ${idx}.`);
        }
        return {
          text: String(q.text).trim(),
          category: String(q.category || 'General').trim(),
          options: q.options.map((o) => String(o).trim()),
          correctOptionIndex: q.correctOptionIndex,
          explanation: String(q.explanation || '').trim()
        };
      });

      const created = await Quiz.create({
        code: cleanCode,
        title: cleanTitle,
        description: String(description || '').trim(),
        scheduledFor: String(scheduledFor || '9:00 PM Live Show').trim(),
        questionDurationMs: Number(questionDurationMs) || env.questionDurationMs,
        graceMs: Number.isFinite(Number(graceMs)) ? Number(graceMs) : env.answerGraceMs,
        questions: normalizedQuestions
      });

      return res.status(201).json({
        ok: true,
        quiz: {
          quizId: String(created._id),
          code: created.code,
          title: created.title,
          totalQuestions: created.questions.length
        }
      });
    } catch (err) {
      if (err?.code === 11000) {
        return res.status(409).json({
          ok: false,
          code: 'DUPLICATE_CODE',
          message: 'A quiz with this code already exists.'
        });
      }
      if (err.message?.startsWith('Invalid question')) {
        return res.status(400).json({ ok: false, code: 'INVALID_QUESTION', message: err.message });
      }
      return next(err);
    }
  });

  router.post('/quizzes/:quizId/reset', async (req, res, next) => {
    try {
      const clearPlayers = Boolean(req.body?.clearPlayers);
      const result = await engine.resetQuiz(req.params.quizId, { clearPlayers });
      if (!result.ok && result.code === 'TIMER_ACTIVE') {
        return res.status(409).json(result);
      }
      return res.json(result);
    } catch (err) {
      return next(err);
    }
  });

  return router;
}
