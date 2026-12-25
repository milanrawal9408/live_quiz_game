import dotenv from 'dotenv';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Load server/.env first, then fallback to monorepo root .env
dotenv.config({ path: path.resolve(__dirname, '../../.env') });
dotenv.config({ path: path.resolve(__dirname, '../../../.env') });

function toInt(val, fallback) {
  const parsed = Number.parseInt(val, 10);
  return Number.isFinite(parsed) ? parsed : fallback;
}

export const env = {
  port: toInt(process.env.PORT, 4000),
  nodeEnv: process.env.NODE_ENV || 'development',
  clientOrigin: process.env.CLIENT_ORIGIN || 'http://localhost:5173',
  mongodbUri: process.env.MONGODB_URI || 'mongodb://127.0.0.1:27017/live_quiz_show',
  redisUrl: (process.env.REDIS_URL || '').trim(),
  questionDurationMs: Math.max(1000, toInt(process.env.QUESTION_DURATION_MS, 10000)),
  answerGraceMs: Math.max(0, toInt(process.env.ANSWER_GRACE_MS, 0)),
  hostSecret: process.env.HOST_SECRET || 'host-9pm-secret',
  batchIntervalMs: Math.max(50, toInt(process.env.BATCH_INTERVAL_MS, 250)),
  rateLimitWindowMs: Math.max(1000, toInt(process.env.RATE_LIMIT_WINDOW_MS, 10000)),
  rateLimitMaxRequests: Math.max(5, toInt(process.env.RATE_LIMIT_MAX_REQUESTS, 60)),
  socketRateLimitPerSec: Math.max(2, toInt(process.env.SOCKET_RATE_LIMIT_PER_SEC, 12))
};
