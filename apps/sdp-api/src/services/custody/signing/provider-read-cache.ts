/** At most this many keys are held per cache; the oldest is evicted first. */
const MAX_ENTRIES = 100;

interface Entry<T> {
  value: Promise<T>;
  /** While the read is in flight it is shared and never expires; null until it settles. */
  expiresAtMs: number | null;
}

export interface ProviderReadCache<T> {
  /** The cached answer under `key`, or `load`'s, shared with every caller while it is in flight. */
  read(key: string, load: () => Promise<T>): Promise<T>;
}

/**
 * An in-process cache for a provider read that moves nothing. Concurrent reads of one key share
 * one request; an answer is kept for `ttlMs` after it arrives; a failed read is never kept.
 */
export function createProviderReadCache<T>(ttlMs: number): ProviderReadCache<T> {
  const entries = new Map<string, Entry<T>>();
  return {
    read(key, load) {
      const cached = entries.get(key);
      if (cached && (cached.expiresAtMs === null || cached.expiresAtMs > Date.now()))
        return cached.value;
      if (!entries.has(key) && entries.size >= MAX_ENTRIES) {
        const oldest = entries.keys().next();
        if (!oldest.done) entries.delete(oldest.value);
      }
      const entry: Entry<T> = { value: load(), expiresAtMs: null };
      entries.set(key, entry);
      entry.value.then(
        () => {
          entry.expiresAtMs = Date.now() + ttlMs;
        },
        () => {
          if (entries.get(key) === entry) entries.delete(key);
        }
      );
      return entry.value;
    },
  };
}
