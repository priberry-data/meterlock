// Cloudflare KV store. KV has no atomic add: two calls at the same moment can both read 9 of 10 and both write 10.
// A KV write can also take up to a minute to show in other locations. So under parallel load the limits are soft,
// and createGuard refuses this store unless you set acceptRaces: true. Prefer durableObjectStore() on Workers.
export function kvStore(namespace, { prefix = "meterlock:" } = {}) {
  if (!namespace || typeof namespace.get !== "function" || typeof namespace.put !== "function") throw new Error("meterlock: kvStore needs a KV namespace binding");
  const ttl = (s) => Math.max(60, s); // KV's shortest expiry is 60 seconds
  return {
    atomic: false,
    async reserve(key, amount, limit, ttlSeconds) {
      const used = Number((await namespace.get(prefix + key)) ?? 0);
      if (!Number.isFinite(used)) throw new Error("unreadable counter in KV");
      if (used + amount > limit) return { ok: false, used };
      await namespace.put(prefix + key, String(used + amount), { expirationTtl: ttl(ttlSeconds) });
      return { ok: true, used: used + amount };
    },
    async adjust(key, delta, ttlSeconds) {
      const used = Number((await namespace.get(prefix + key)) ?? 0);
      await namespace.put(prefix + key, String(Math.max(0, (Number.isFinite(used) ? used : 0) + delta)), { expirationTtl: ttl(ttlSeconds) });
    },
  };
}
