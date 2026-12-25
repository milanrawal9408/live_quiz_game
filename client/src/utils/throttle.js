/**
 * Leading-edge throttle / lock for patchy mobile networks so double-taps
 * and jittery retries do not spam socket events.
 */
export function throttleLeading(fn, waitMs = 350) {
  let lastCall = 0;
  return (...args) => {
    const now = Date.now();
    if (now - lastCall < waitMs) {
      return undefined;
    }
    lastCall = now;
    return fn(...args);
  };
}

/**
 * Trailing debounce for search / input / resize / reconnect bursts.
 */
export function debounceTrailing(fn, waitMs = 250) {
  let timer = null;
  return (...args) => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      fn(...args);
    }, waitMs);
  };
}
