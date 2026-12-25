/**
 * Coalesces high-frequency room updates (e.g., player join bursts, live answer vote bars,
 * and leaderboard ticks) into fixed-interval batched Socket.IO broadcasts so patchy mobile
 * clients and event loops aren't overwhelmed by N^2 fan-out.
 */
export class BroadcastBatcher {
  constructor(io, intervalMs = 250) {
    this.io = io;
    this.intervalMs = intervalMs;
    this.pending = new Map(); // `${room}::${event}` -> { room, event, payload }
    this.timer = null;
  }

  schedule(room, event, payloadOrFactory) {
    const key = `${room}::${event}`;
    this.pending.set(key, { room, event, payloadOrFactory });
    if (!this.timer) {
      this.timer = setTimeout(() => this.flush(), this.intervalMs);
      if (typeof this.timer.unref === 'function') {
        this.timer.unref();
      }
    }
  }

  async flush() {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.pending.size === 0) return;

    const entries = Array.from(this.pending.values());
    this.pending.clear();

    for (const { room, event, payloadOrFactory } of entries) {
      try {
        const payload =
          typeof payloadOrFactory === 'function' ? await payloadOrFactory() : payloadOrFactory;
        if (payload !== undefined && payload !== null) {
          this.io.to(room).emit(event, payload);
        }
      } catch (err) {
        console.error(`[BroadcastBatcher] Failed to emit ${event} to ${room}:`, err.message);
      }
    }
  }

  stop() {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.pending.clear();
  }
}
