// Inflight request deduplication.
// Prevents thundering herd: concurrent requests for the same key share one promise.

// The Map can be typed as Promise<unknown> at the call site so a single map
// can dedupe heterogeneous work; T is inferred from `fn`'s return type.
export function deduped<T>(
  inflight: Map<string, Promise<unknown>>,
  key: string,
  fn: () => Promise<T>,
): Promise<T> {
  const existing = inflight.get(key) as Promise<T> | undefined;
  if (existing) return existing;
  let promise: Promise<T>;
  try {
    promise = Promise.resolve(fn()).finally(() => {
      // An invalidation may have started a newer request for the same key.
      if (inflight.get(key) === promise) inflight.delete(key);
    });
  } catch (err) {
    return Promise.reject(err);
  }
  inflight.set(key, promise);
  return promise;
}

// Single-flight cold-fetch registry with coalescing telemetry, built on deduped().
export class InflightFetches {
  private readonly inflight = new Map<string, Promise<unknown>>();
  private started = 0;
  private coalesced = 0;

  run<T>(key: string, fn: () => Promise<T>): Promise<T> {
    if (this.inflight.has(key)) {
      this.coalesced++;
    } else {
      this.started++;
    }
    return deduped(this.inflight, key, fn);
  }

  stats(): { inFlight: number; started: number; coalesced: number } {
    return {
      inFlight: this.inflight.size,
      started: this.started,
      coalesced: this.coalesced,
    };
  }
}
