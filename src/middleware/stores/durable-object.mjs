// Cloudflare Durable Object store: one object holds the counters, and it handles one request at a time (the queue
// below makes that explicit), so the check and the add can't interleave.
//
// wrangler.toml:
//   [[durable_objects.bindings]]
//   name = "METERLOCK"
//   class_name = "MeterlockCounter"
//   [[migrations]]
//   tag = "meterlock-v1"
//   new_sqlite_classes = ["MeterlockCounter"]
// and in your Worker: export { MeterlockCounter } from "./meterlock/index.mjs";
export class MeterlockCounter {
  constructor(state) {
    this.storage = state.storage;
    this.queue = Promise.resolve();
  }
  fetch(request) {
    const run = this.queue.then(() => this.handle(request));
    this.queue = run.catch(() => {});
    return run;
  }
  async handle(request) {
    const { op, key, amount, limit, ttl } = await request.json();
    if (typeof key !== "string" || !Number.isFinite(amount)) return Response.json({ error: "bad request" }, { status: 400 });
    const now = Date.now();
    const e = await this.storage.get(key);
    const used = e && e.expires > now ? e.used : 0;
    const expires = e && e.expires > now ? e.expires : now + ttl * 1000;
    if (op === "reserve") {
      if (used + amount > limit) return Response.json({ ok: false, used });
      await this.storage.put(key, { used: used + amount, expires });
      await this.cleanLater(now);
      return Response.json({ ok: true, used: used + amount });
    }
    if (op === "adjust") {
      await this.storage.put(key, { used: Math.max(0, used + amount), expires });
      return Response.json({ ok: true, used: Math.max(0, used + amount) });
    }
    return Response.json({ error: "bad op" }, { status: 400 });
  }
  async cleanLater(now) {
    if (typeof this.storage.getAlarm !== "function") return;
    if ((await this.storage.getAlarm()) == null) await this.storage.setAlarm(now + 3_600_000);
  }
  async alarm() {
    const now = Date.now();
    const all = await this.storage.list();
    const dead = [...all].filter(([, e]) => !e || e.expires <= now).map(([k]) => k);
    for (let i = 0; i < dead.length; i += 128) await this.storage.delete(dead.slice(i, i + 128));
    if (all.size > dead.length) await this.storage.setAlarm(now + 3_600_000);
  }
}

export function durableObjectStore(namespace, { name = "meterlock" } = {}) {
  if (!namespace || typeof namespace.idFromName !== "function") throw new Error("meterlock: durableObjectStore needs a Durable Object namespace binding");
  const stub = () => namespace.get(namespace.idFromName(name));
  async function call(body) {
    const r = await stub().fetch("https://meterlock.internal/", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    if (!r.ok) throw new Error(`the counter object answered ${r.status}`);
    return r.json();
  }
  return {
    atomic: true,
    async reserve(key, amount, limit, ttl) {
      const j = await call({ op: "reserve", key, amount, limit, ttl });
      return { ok: j?.ok === true, used: Number(j?.used) };
    },
    async adjust(key, amount, ttl) {
      await call({ op: "adjust", key, amount, ttl });
    },
  };
}
