import http from 'node:http';
import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import { Server as SocketIOServer } from 'socket.io';
import { createAdapter } from '@socket.io/redis-adapter';
import Redis from 'ioredis';

import { env } from './config/env.js';
import { createStateStore } from './state/StateStore.js';
import { QuizEngine } from './services/quizEngine.js';
import { createHttpRateLimiter } from './middleware/rateLimit.js';
import { createQuizRouter } from './routes/quizRoutes.js';
import { createHostRouter } from './routes/hostRoutes.js';
import { registerSocketHandlers } from './socket/registerHandlers.js';

export async function createServerInstance(customConfig = {}) {
  const config = { ...env, ...customConfig };
  const stateStore = await createStateStore(config.redisUrl);

  const app = express();
  const server = http.createServer(app);

  const allowedOrigins = config.clientOrigin
    .split(',')
    .map((o) => o.trim())
    .filter(Boolean);

  app.use(helmet({ crossOriginResourcePolicy: false }));
  app.use(
    cors({
      origin: allowedOrigins.length ? allowedOrigins : true,
      credentials: true
    })
  );
  app.use(express.json({ limit: '256kb' }));
  app.use(
    '/api',
    createHttpRateLimiter({
      windowMs: config.rateLimitWindowMs,
      max: config.rateLimitMaxRequests
    })
  );

  const io = new SocketIOServer(server, {
    cors: {
      origin: allowedOrigins.length ? allowedOrigins : true,
      credentials: true
    },
    pingInterval: 15000,
    pingTimeout: 20000,
    perMessageDeflate: false
  });

  let pubClient = null;
  let subClient = null;
  if (config.redisUrl) {
    pubClient = new Redis(config.redisUrl);
    subClient = pubClient.duplicate();
    io.adapter(createAdapter(pubClient, subClient));
  }

  const engine = new QuizEngine({ io, stateStore, config });

  app.use('/api', createQuizRouter({ engine, stateStore }));
  app.use('/api/host', createHostRouter({ engine, config }));

  app.use((err, _req, res, _next) => {
    console.error('[Express] Unhandled error:', err);
    res.status(500).json({ ok: false, code: 'SERVER_ERROR', message: 'Internal server error.' });
  });

  registerSocketHandlers(io, engine, config);

  async function closeAll() {
    engine.shutdown();
    await new Promise((resolve) => io.close(() => resolve()));
    if (pubClient) await pubClient.quit();
    if (subClient) await subClient.quit();
    await stateStore.close();
  }

  return { app, server, io, engine, stateStore, config, closeAll };
}
