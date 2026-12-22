// In-memory store: for tests and single-process servers. Each instance of a serverless function has its own memory,
// so on Vercel, Netlify, Supabase or Workers this limits nothing across instances: use another store there.
// reserve() does its read and write with no await in between, so parallel calls can't both slip under the limit.
export function memoryStore({ now = Date.now } = {}) {
  const map = new Map();
  let lastSweep = 0;
  function live(key) {
    const e = map.get(key);
    if (e && e.expires <= now()) {
      map.delete(key);
      return undefined;
    }
    return e;
  }
  function sweep() {
    const t = now();
    if (map.size < 10_000 || t - lastSweep < 1000) return;
    lastSweep = t;
    for (const [k, e] of map) if (e.expires <= t) map.delete(k);
  }
  return {
    atomic: true,
    async reserve(key, amount, limit, ttlSeconds) {
      sweep();
      const e = live(key);
      const used = e ? e.used : 0;
      if (used + amount > limit) return { ok: false, used };
      map.set(key, { used: used + amount, expires: e ? e.expires : now() + ttlSeconds * 1000 });
      return { ok: true, used: used + amount };
    },
    async adjust(key, delta, ttlSeconds) {
      const e = live(key);
      map.set(key, { used: Math.max(0, (e ? e.used : 0) + delta), expires: e ? e.expires : now() + ttlSeconds * 1000 });
    },
    // For tests and debugging only.
    peek: (key) => live(key)?.used ?? 0,
  };
}
