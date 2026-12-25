import { useEffect, useState } from 'react';

/**
 * Tracks remaining milliseconds against the server-authoritative expiresAt timestamp,
 * compensating for local device clock skew via clockOffsetMs = serverNow - Date.now().
 */
export function useServerTimer({ expiresAt, durationMs = 10000, clockOffsetMs = 0, active = false }) {
  const [remainingMs, setRemainingMs] = useState(() => {
    if (!active || !expiresAt) return 0;
    return Math.max(0, expiresAt - (Date.now() + clockOffsetMs));
  });

  useEffect(() => {
    if (!active || !expiresAt) {
      setRemainingMs(0);
      return undefined;
    }

    const update = () => {
      const serverEstimatedNow = Date.now() + clockOffsetMs;
      setRemainingMs(Math.max(0, expiresAt - serverEstimatedNow));
    };

    update();
    const id = setInterval(update, 50);
    return () => clearInterval(id);
  }, [expiresAt, clockOffsetMs, active]);

  const pct = durationMs > 0 ? Math.max(0, Math.min(100, (remainingMs / durationMs) * 100)) : 0;
  const secondsLeft = (remainingMs / 1000).toFixed(1);

  return {
    remainingMs,
    pct,
    secondsLeft,
    isExpired: active && remainingMs <= 0
  };
}
