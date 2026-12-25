import rateLimit from 'express-rate-limit';

export function createHttpRateLimiter({ windowMs, max }) {
  return rateLimit({
    windowMs,
    max,
    standardHeaders: true,
    legacyHeaders: false,
    message: {
      ok: false,
      code: 'RATE_LIMITED',
      message: 'Too many requests, please slow down.'
    }
  });
}

/**
 * Lightweight per-socket token bucket rate limiter for high-frequency Socket.IO events.
 */
export class SocketRateLimiter {
  constructor(maxPerSecond = 12) {
    this.capacity = Math.max(2, maxPerSecond);
    this.refillPerMs = this.capacity / 1000;
    this.buckets = new Map(); // socketId -> { tokens, lastRefill }
  }

  consume(socketId, cost = 1) {
    const now = Date.now();
    let bucket = this.buckets.get(socketId);
    if (!bucket) {
      bucket = { tokens: this.capacity, lastRefill: now };
      this.buckets.set(socketId, bucket);
    } else {
      const elapsed = Math.max(0, now - bucket.lastRefill);
      bucket.tokens = Math.min(this.capacity, bucket.tokens + elapsed * this.refillPerMs);
      bucket.lastRefill = now;
    }

    if (bucket.tokens < cost) {
      return false;
    }
    bucket.tokens -= cost;
    return true;
  }

  remove(socketId) {
    this.buckets.delete(socketId);
  }
}
