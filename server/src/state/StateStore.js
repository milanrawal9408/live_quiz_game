import { InMemoryStateStore } from './InMemoryStateStore.js';
import { RedisStateStore } from './RedisStateStore.js';

/**
 * Factory returning a Redis-backed StateStore when REDIS_URL is configured,
 * or an atomic in-memory fallback when REDIS_URL is empty.
 */
export async function createStateStore(redisUrl) {
  if (redisUrl) {
    const store = new RedisStateStore(redisUrl);
    await store.connect();
    return store;
  }
  return new InMemoryStateStore();
}
