export const BASE_CORRECT_POINTS = 500;
export const MAX_SPEED_BONUS = 500;

/**
 * Validates whether a submission falls within the server-authoritative
 * [startedAt, expiresAt + graceMs] window and calculates speed + accuracy points.
 */
export function evaluateAnswer({
  startedAt,
  expiresAt,
  graceMs = 0,
  serverReceivedAt = Date.now(),
  selectedOptionIndex,
  correctOptionIndex
}) {
  if (!Number.isFinite(startedAt) || !Number.isFinite(expiresAt)) {
    return { valid: false, code: 'NO_ACTIVE_QUESTION', message: 'No active question window.' };
  }

  if (serverReceivedAt < startedAt) {
    return { valid: false, code: 'NOT_STARTED', message: 'Question has not started yet.' };
  }

  const hardDeadline = expiresAt + Math.max(0, graceMs);
  if (serverReceivedAt > hardDeadline) {
    return {
      valid: false,
      code: 'LATE_ANSWER',
      message: 'Time is up! Answer arrived after the 10-second window.'
    };
  }

  const durationMs = Math.max(1, expiresAt - startedAt);
  const clampedReceivedAt = Math.min(serverReceivedAt, expiresAt);
  const responseMs = Math.max(0, clampedReceivedAt - startedAt);
  const remainingMs = Math.max(0, expiresAt - clampedReceivedAt);

  const isCorrect = selectedOptionIndex === correctOptionIndex;
  if (!isCorrect) {
    return {
      valid: true,
      isCorrect: false,
      points: 0,
      responseMs,
      remainingMs
    };
  }

  const speedRatio = Math.max(0, Math.min(1, remainingMs / durationMs));
  const points = Math.round(BASE_CORRECT_POINTS + MAX_SPEED_BONUS * speedRatio);

  return {
    valid: true,
    isCorrect: true,
    points,
    responseMs,
    remainingMs
  };
}
