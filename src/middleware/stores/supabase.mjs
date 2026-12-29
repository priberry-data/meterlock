// Supabase store: a table and two SQL functions (migrations/meterlock.sql), called over the REST API.
// Use a server-side secret key (the service_role key or a secret key, never the anon key): the table has Row Level
// Security on with no policies, and the functions can't be run by anon or signed-in users.
// The check and the add happen in one SQL statement, so two calls at once can't both fit under the limit.
export function supabaseStore({ url, serviceKey, fetchFn = globalThis.fetch } = {}) {
  if (typeof url !== "string" || !/^https?:\/\//.test(url)) throw new Error("meterlock: supabaseStore needs the project url");
  if (typeof serviceKey !== "string" || !serviceKey) throw new Error("meterlock: supabaseStore needs a server-side secret key");
  if (/^sb_publishable_/.test(serviceKey)) throw new Error("meterlock: supabaseStore needs a secret key (sb_secret_…), not the publishable one");
  // The newer sb_secret_ keys aren't JWTs: they go in the apikey header only.
  const auth = serviceKey.startsWith("sb_") ? {} : { authorization: `Bearer ${serviceKey}` };
  const base = url.replace(/\/+$/, "");
  async function rpc(name, args) {
    const r = await fetchFn(`${base}/rest/v1/rpc/${name}`, {
      method: "POST",
      headers: { apikey: serviceKey, ...auth, "content-type": "application/json" },
      body: JSON.stringify(args),
    });
    if (!r.ok) throw new Error(`Supabase answered ${r.status}`);
    return r.json();
  }
  return {
    atomic: true,
    async reserve(key, amount, limit, ttlSeconds) {
      const j = await rpc("meterlock_reserve", { p_key: key, p_amount: amount, p_limit: limit, p_ttl_seconds: ttlSeconds });
      return { ok: j?.ok === true, used: Number(j?.used) };
    },
    async adjust(key, delta, ttlSeconds) {
      await rpc("meterlock_adjust", { p_key: key, p_delta: delta, p_ttl_seconds: ttlSeconds });
    },
  };
}
