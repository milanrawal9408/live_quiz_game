const SCORE_FACTOR = 10_000_000;
const MAX_RESPONSE_MS = 9_999_999;

export function computeCompositeScore(score, totalResponseMs) {
  const clampedMs = Math.max(0, Math.min(MAX_RESPONSE_MS, Math.round(totalResponseMs || 0)));
  return (score || 0) * SCORE_FACTOR + (MAX_RESPONSE_MS - clampedMs);
}

/**
 * In-memory atomic hot-state store and leaderboard fallback when REDIS_URL is unset.
 */
export class InMemoryStateStore {
  constructor() {
    this.mode = 'memory';
    this.activeQuestions = new Map(); // quizId -> question state
    this.answerLocks = new Map(); // `${quizId}:${questionIndex}:${playerId}` -> expiresAtMs
    this.optionVotes = new Map(); // `${quizId}:${questionIndex}` -> number[]
    this.players = new Map(); // quizId -> Map<playerId, playerMeta>
  }

  async setActiveQuestion(quizId, state) {
    this.activeQuestions.set(String(quizId), { ...state });
  }

  async getActiveQuestion(quizId) {
    const entry = this.activeQuestions.get(String(quizId));
    return entry ? { ...entry } : null;
  }

  async updateQuestionStatus(quizId, status) {
    const key = String(quizId);
    const entry = this.activeQuestions.get(key);
    if (entry) {
      entry.status = status;
    }
  }

  async clearActiveQuestion(quizId) {
    this.activeQuestions.delete(String(quizId));
  }

  async claimAnswerSlot(quizId, questionIndex, playerId, ttlSeconds = 3600) {
    const lockKey = `${quizId}:${questionIndex}:${playerId}`;
    const now = Date.now();
    const existingExpiry = this.answerLocks.get(lockKey);
    if (existingExpiry && existingExpiry > now) {
      return false;
    }
    this.answerLocks.set(lockKey, now + ttlSeconds * 1000);
    return true;
  }

  async releaseAnswerSlot(quizId, questionIndex, playerId) {
    this.answerLocks.delete(`${quizId}:${questionIndex}:${playerId}`);
  }

  async recordOptionVote(quizId, questionIndex, optionIndex, optionCount = 4) {
    const key = `${quizId}:${questionIndex}`;
    let counts = this.optionVotes.get(key);
    if (!counts) {
      counts = new Array(optionCount).fill(0);
      this.optionVotes.set(key, counts);
    }
    if (optionIndex >= 0 && optionIndex < counts.length) {
      counts[optionIndex] += 1;
    }
    return [...counts];
  }

  async getOptionVotes(quizId, questionIndex, optionCount = 4) {
    const key = `${quizId}:${questionIndex}`;
    const counts = this.optionVotes.get(key) || new Array(optionCount).fill(0);
    const normalized = Array.from({ length: optionCount }, (_, i) => counts[i] || 0);
    const totalVotes = normalized.reduce((sum, n) => sum + n, 0);
    return { distribution: normalized, totalVotes };
  }

  _getQuizPlayersMap(quizId) {
    const key = String(quizId);
    let map = this.players.get(key);
    if (!map) {
      map = new Map();
      this.players.set(key, map);
    }
    return map;
  }

  async upsertPlayerScore(quizId, player) {
    const map = this._getQuizPlayersMap(quizId);
    const existing = map.get(player.playerId);
    map.set(player.playerId, {
      playerId: player.playerId,
      name: player.name,
      score: player.score ?? existing?.score ?? 0,
      correctCount: player.correctCount ?? existing?.correctCount ?? 0,
      totalResponseMs: player.totalResponseMs ?? existing?.totalResponseMs ?? 0,
      joinedAtMs: player.joinedAtMs ?? existing?.joinedAtMs ?? Date.now()
    });
  }

  async incrementPlayerScore(quizId, playerId, points, responseMs, isCorrect) {
    const map = this._getQuizPlayersMap(quizId);
    const existing = map.get(playerId);
    if (!existing) {
      return null;
    }
    existing.score += points;
    existing.totalResponseMs += responseMs;
    if (isCorrect) {
      existing.correctCount += 1;
    }
    return { ...existing };
  }

  _sortedPlayers(quizId) {
    const map = this._getQuizPlayersMap(quizId);
    return Array.from(map.values()).sort((a, b) => {
      const compDiff =
        computeCompositeScore(b.score, b.totalResponseMs) -
        computeCompositeScore(a.score, a.totalResponseMs);
      if (compDiff !== 0) return compDiff;
      return (a.joinedAtMs || 0) - (b.joinedAtMs || 0);
    });
  }

  async getLeaderboard(quizId, limit = 15) {
    const sorted = this._sortedPlayers(quizId);
    const top = sorted.slice(0, limit).map((entry, idx) => ({
      rank: idx + 1,
      playerId: entry.playerId,
      name: entry.name,
      score: entry.score,
      correctCount: entry.correctCount,
      totalResponseMs: entry.totalResponseMs
    }));
    return { top, totalPlayers: sorted.length };
  }

  async getPlayerRank(quizId, playerId) {
    const sorted = this._sortedPlayers(quizId);
    const index = sorted.findIndex((p) => p.playerId === playerId);
    if (index === -1) {
      return {
        rank: null,
        score: 0,
        correctCount: 0,
        totalResponseMs: 0,
        totalPlayers: sorted.length
      };
    }
    const entry = sorted[index];
    return {
      rank: index + 1,
      score: entry.score,
      correctCount: entry.correctCount,
      totalResponseMs: entry.totalResponseMs,
      totalPlayers: sorted.length
    };
  }

  async clearQuizHotState(quizId) {
    const prefix = `${quizId}:`;
    this.activeQuestions.delete(String(quizId));
    this.players.delete(String(quizId));
    for (const key of this.answerLocks.keys()) {
      if (key.startsWith(prefix)) this.answerLocks.delete(key);
    }
    for (const key of this.optionVotes.keys()) {
      if (key.startsWith(prefix)) this.optionVotes.delete(key);
    }
  }

  async close() {}
}
