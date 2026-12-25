import { io } from 'socket.io-client';

const SOCKET_URL = import.meta.env.VITE_SOCKET_URL || undefined;
export const API_BASE = import.meta.env.VITE_API_URL || '';

export function createQuizSocket() {
  return io(SOCKET_URL, {
    transports: ['polling', 'websocket'],
    reconnection: true,
    reconnectionAttempts: Infinity,
    reconnectionDelay: 600,
    reconnectionDelayMax: 4000,
    randomizationFactor: 0.4,
    timeout: 8000
  });
}

/**
 * Emits a Socket.IO event with an acknowledgment timeout so patchy mobile networks
 * fail gracefully rather than hanging UI buttons forever.
 */
export function emitWithAck(socket, event, payload, timeoutMs = 6000) {
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        resolve({
          ok: false,
          code: 'ACK_TIMEOUT',
          message: 'Network timeout — check your connection and try again.'
        });
      }
    }, timeoutMs);

    socket.emit(event, payload, (response) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        resolve(response || { ok: false, code: 'EMPTY_ACK', message: 'Empty server response.' });
      }
    });
  });
}

export function computeClockOffset(serverNow) {
  if (!Number.isFinite(serverNow)) return 0;
  return serverNow - Date.now();
}
