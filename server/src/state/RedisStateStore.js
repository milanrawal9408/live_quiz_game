import Redis from 'ioredis';
import { computeCompositeScore } from './InMemoryStateStore.js';

const INCREMENT_SCORE_LUA = `
local playerKey = KEYS[1]
local zsetKey = KEYS[2]
local playerId = ARGV[1]
local addPoints = tonumber(ARGV[2])
local addMs = tonumber(ARGV[3])
local addCorrect = tonumber(ARGV[4])
local scoreFactor = tonumber(ARGV[5])
local maxMs = tonumber(ARGV[6])

if redis.call('EXISTS', playerKey) == 0 then
  return nil
end

local newScore = redis.call('HINCRBY', playerKey, 'score', addPoints)
local newMs = redis.call('HINCRBY', playerKey, 'totalResponseMs', addMs)
local newCorrect = redis.call('HINCRBY', playerKey, 'correctCount', addCorrect)

local clampedMs = math.min(maxMs, math.max(0, newMs))
local composite = newScore * scoreFactor + (maxMs - clampedMs)
redis.call('ZADD', zsetKey, composite, playerId)

return { newScore, newCorrect, newMs }
`;

/**
 * Redis-backed hot-state store using atomic SET NX EX locks, Hashes, and ZSET leaderboards.
 */
export class RedisStateStore {
  constructor(redisUrl) {
    this.mode = 'redis';
    this.redisUrl = redisUrl;
    this.client = new Redis(redisUrl, {
      maxRetriesPerRequest: 3,
      enableReadyCheck: true,
      lazyConnect: true
    });
  }

  async connect() {
    if (this.client.status === 'wait') {
      await this.client.connect();
    }
    await this.client.ping();
  }

  _activeKey(quizId) {
    return `quiz:${quizId}:active`;
  }

  _lockKey(quizId, questionIndex, playerId) {
    return `quiz:${quizId}:q:${questionIndex}:lock:${playerId}`;
  }

  _votesKey(quizId, questionIndex) {
    return `quiz:${quizId}:q:${questionIndex}:votes`;
  }

  _zsetKey(quizId) {
    return `quiz:${quizId}:leaderboard`;
  }

  _playerKey(quizId, playerId) {
    return `quiz:${quizId}:player:${playerId}`;
  }

  async setActiveQuestion(quizId, state) {
    await this.client.set(this._activeKey(quizId), JSON.stringify(state), 'EX', 86400);
  }

  async getActiveQuestion(quizId) {
    const raw = await this.client.get(this._activeKey(quizId));
    return raw ? JSON.parse(raw) : null;
  }

  async updateQuestionStatus(quizId, status) {
    const current = await this.getActiveQuestion(quizId);
    if (current) {
      current.status = status;
      await this.setActiveQuestion(quizId, current);
    }
  }

  async clearActiveQuestion(quizId) {
    await this.client.del(this._activeKey(quizId));
  }

  async claimAnswerSlot(quizId, questionIndex, playerId, ttlSeconds = 3600) {
    const res = await this.client.set(
      this._lockKey(quizId, questionIndex, playerId),
      '1',
      'EX',
      ttlSeconds,
      'NX'
    );
    return res === 'OK';
  }

  async releaseAnswerSlot(quizId, questionIndex, playerId) {
    await this.client.del(this._lockKey(quizId, questionIndex, playerId));
  }

  async recordOptionVote(quizId, questionIndex, optionIndex, optionCount = 4) {
    const key = this._votesKey(quizId, questionIndex);
    await this.client.hincrby(key, String(optionIndex), 1);
    await this.client.expire(key, 86400);
    const { distribution } = await this.getOptionVotes(quizId, questionIndex, optionCount);
    return distribution;
  }

  async getOptionVotes(quizId, questionIndex, optionCount = 4) {
    const raw = await this.client.hgetall(this._votesKey(quizId, questionIndex));
    const distribution = Array.from({ length: optionCount }, (_, i) =>
      Number.parseInt(raw[String(i)] || '0', 10)
    );
    const totalVotes = distribution.reduce((sum, n) => sum + n, 0);
    return { distribution, totalVotes };
  }

  async upsertPlayerScore(quizId, player) {
    const pKey = this._playerKey(quizId, player.playerId);
    const zKey = this._zsetKey(quizId);
    const score = player.score ?? 0;
    const correctCount = player.correctCount ?? 0;
    const totalResponseMs = player.totalResponseMs ?? 0;
    const composite = computeCompositeScore(score, totalResponseMs);

    const pipeline = this.client.pipeline();
    pipeline.hset(pKey, {
      playerId: player.playerId,
      name: player.name,
      score: String(score),
      correctCount: String(correctCount),
      totalResponseMs: String(totalResponseMs)
    });
    pipeline.expire(pKey, 86400);
    pipeline.zadd(zKey, composite, player.playerId);
    pipeline.expire(zKey, 86400);
    await pipeline.exec();
  }

  async incrementPlayerScore(quizId, playerId, points, responseMs, isCorrect) {
    const res = await this.client.eval(
      INCREMENT_SCORE_LUA,
      2,
      this._playerKey(quizId, playerId),
      this._zsetKey(quizId),
      playerId,
      String(points),
      String(responseMs),
      isCorrect ? '1' : '0',
      '10000000',
      '9999999'
    );
    if (!res) return null;
    const name = await this.client.hget(this._playerKey(quizId, playerId), 'name');
    return {
      playerId,
      name: name || 'Player',
      score: Number(res[0]),
      correctCount: Number(res[1]),
      totalResponseMs: Number(res[2])
    };
  }

  async getLeaderboard(quizId, limit = 15) {
    const zKey = this._zsetKey(quizId);
    const [ids, totalPlayers] = await Promise.all([
      this.client.zrevrange(zKey, 0, Math.max(0, limit - 1)),
      this.client.zcard(zKey)
    ]);

    if (!ids.length) {
      return { top: [], totalPlayers: 0 };
    }

    const pipeline = this.client.pipeline();
    for (const id of ids) {
      pipeline.hgetall(this._playerKey(quizId, id));
    }
    const results = await pipeline.exec();

    const top = ids.map((id, idx) => {
      const data = results[idx]?.[1] || {};
      return {
        rank: idx + 1,
        playerId: id,
        name: data.name || 'Player',
        score: Number.parseInt(data.score || '0', 10),
        correctCount: Number.parseInt(data.correctCount || '0', 10),
        totalResponseMs: Number.parseInt(data.totalResponseMs || '0', 10)
      };
    });

    return { top, totalPlayers };
  }

  async getPlayerRank(quizId, playerId) {
    const zKey = this._zsetKey(quizId);
    const pKey = this._playerKey(quizId, playerId);
    const [zeroRank, totalPlayers, data] = await Promise.all([
      this.client.zrevrank(zKey, playerId),
      this.client.zcard(zKey),
      this.client.hgetall(pKey)
    ]);

    if (zeroRank === null || zeroRank === undefined) {
      return {
        rank: null,
        score: 0,
        correctCount: 0,
        totalResponseMs: 0,
        totalPlayers
      };
    }

    return {
      rank: zeroRank + 1,
      score: Number.parseInt(data.score || '0', 10),
      correctCount: Number.parseInt(data.correctCount || '0', 10),
      totalResponseMs: Number.parseInt(data.totalResponseMs || '0', 10),
      totalPlayers
    };
  }

  async clearQuizHotState(quizId) {
    const patterns = [`quiz:${quizId}:*`];
    for (const pattern of patterns) {
      let cursor = '0';
      do {
        const [nextCursor, keys] = await this.client.scan(cursor, 'MATCH', pattern, 'COUNT', 200);
        cursor = nextCursor;
        if (keys.length > 0) {
          await this.client.del(...keys);
        }
      } while (cursor !== '0');
    }
  }

  async close() {
    if (this.client) {
      await this.client.quit();
    }
  }
}
