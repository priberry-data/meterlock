// Upstash-style Redis over REST (also works with any server that speaks the same REST protocol).
// The check and the add run as one Lua script, which Redis runs start to finish with nothing in between.
export const RESERVE_LUA = `local u = tonumber(redis.call('GET', KEYS[1]) or '0')
local a = tonumber(ARGV[1])
if u + a > tonumber(ARGV[2]) then return {0, u} end
u = redis.call('INCRBY', KEYS[1], a)
if redis.call('TTL', KEYS[1]) < 0 then redis.call('EXPIRE', KEYS[1], ARGV[3]) end
return {1, u}`;
export const ADJUST_LUA = `local u = redis.call('INCRBY', KEYS[1], ARGV[1])
if u < 0 then redis.call('SET', KEYS[1], 0) end
if redis.call('TTL', KEYS[1]) < 0 then redis.call('EXPIRE', KEYS[1], ARGV[2]) end
return u`;

export function upstashStore({ url, token, prefix = "meterlock:", fetchFn = globalThis.fetch } = {}) {
  if (typeof url !== "string" || !/^https?:\/\//.test(url)) throw new Error("meterlock: upstashStore needs the REST url");
  if (typeof token !== "string" || !token) throw new Error("meterlock: upstashStore needs the REST token");
  const base = url.replace(/\/+$/, "");
  async function cmd(args) {
    const r = await fetchFn(base, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(args) });
    const j = await r.json().catch(() => null);
    if (!r.ok || !j || j.error) throw new Error(`the Redis REST API answered ${r.status}`);
    return j.result;
  }
  return {
    atomic: true,
    async reserve(key, amount, limit, ttlSeconds) {
      const res = await cmd(["EVAL", RESERVE_LUA, "1", prefix + key, String(amount), String(limit), String(ttlSeconds)]);
      if (!Array.isArray(res)) throw new Error("unexpected answer from Redis");
      return { ok: Number(res[0]) === 1, used: Number(res[1]) };
    },
    async adjust(key, delta, ttlSeconds) {
      await cmd(["EVAL", ADJUST_LUA, "1", prefix + key, String(delta), String(ttlSeconds)]);
    },
  };
}
