// Runs durableObjectStore() and the whole limiter in workerd, the runtime Cloudflare Workers use, on this computer.
// Not part of `npm test`, because it needs the `miniflare` package (it comes with wrangler):
//
//   MINIFLARE=/path/to/node_modules/miniflare node scripts/real-workerd.mjs
//
// Nothing is deployed and no Cloudflare account is used.
import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

if (!process.env.MINIFLARE) {
  console.error("Set MINIFLARE to the folder of the miniflare package.");
  process.exit(2);
}
const { Miniflare, convertV4MiniflareOptions = (o) => o } = createRequire(import.meta.url)(process.env.MINIFLARE);
const src = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src", "middleware");
const files = ["index.mjs", ...fs.readdirSync(path.join(src, "stores")).map((f) => `stores/${f}`)];

const worker = `
import { createGuard, durableObjectStore, kvStore, MeterlockCounter } from "./index.mjs";
export { MeterlockCounter };
export default {
  async fetch(request, env) {
    const q = new URL(request.url).searchParams;
    const kv = q.get("store") === "kv";
    const store = kv ? kvStore(env.KV) : durableObjectStore(env.METERLOCK, { name: q.get("name") });
    if (q.get("op") === "reserve") return Response.json(await store.reserve(q.get("key"), Number(q.get("amount")), Number(q.get("limit")), Number(q.get("ttl") ?? 60)));
    if (q.get("op") === "adjust") { await store.adjust(q.get("key"), Number(q.get("amount")), 60); return Response.json({}); }
    const guard = createGuard({ store, acceptRaces: kv, platform: "cloudflare", models: ["m"], maxTokens: 100, perUser: false, perIp: q.get("ip") ? { requests: 3, windowSeconds: 3600 } : false, storeTimeoutMs: 10000, budget: { perUserDaily: 1000, totalDaily: Number(q.get("total") ?? 100000) } });
    const gate = await guard.begin(request, { userId: q.get("user") });
    if (!gate.ok) return gate.response();
    const settled = q.get("settle") ? await gate.settle({ inputTokens: 1, outputTokens: 1 }) : null;
    return Response.json({ reserved: gate.reserved, settled, body: gate.body });
  },
};`;

// Miniflare 5 renamed its options and ships this converter; version 4 takes them as they are.
const mf = new Miniflare(convertV4MiniflareOptions({
  modules: [
    { type: "ESModule", path: "worker.mjs", contents: worker },
    ...files.map((f) => ({ type: "ESModule", path: f, contents: fs.readFileSync(path.join(src, f), "utf8") })),
  ],
  compatibilityDate: "2026-06-01",
  cf: false, // no lookup of this computer's location
  durableObjects: { METERLOCK: { className: "MeterlockCounter", useSQLite: true } },
  kvNamespaces: ["KV"],
}));
let passed = 0;
const step = async (name, fn) => {
  await fn();
  passed++;
  console.log(`ok  ${name}`);
};
const url = (q) => `http://worker/?${new URLSearchParams(q)}`;
const op = async (q) => {
  const r = await mf.dispatchFetch(url(q));
  assert.equal(r.status, 200, await r.clone().text());
  return r.json();
};
const call = (q, headers = {}) => mf.dispatchFetch(url(q), { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify({ model: "m", max_tokens: 9999, messages: [{ content: "x" }] }) });
const forty = (fn) => Promise.all(Array.from({ length: 40 }, (_, i) => fn(i)));

try {
  await step("40 requests at once on a new counter, 25 rounds: exactly 5 get through every time", async () => {
    for (let round = 0; round < 25; round++) {
      const r = await forty(() => op({ op: "reserve", name: "race", key: `k${round}`, amount: 10, limit: 50 }));
      assert.equal(r.filter((x) => x.ok).length, 5);
    }
  });
  await step("a refused call says what is used and adds nothing; adjust never goes below zero", async () => {
    assert.deepEqual(await op({ op: "reserve", name: "race", key: "k0", amount: 1, limit: 50 }), { ok: false, used: 50 });
    await op({ op: "adjust", name: "race", key: "k0", amount: -500 });
    assert.deepEqual(await op({ op: "reserve", name: "race", key: "k0", amount: 1, limit: 50 }), { ok: true, used: 1 });
  });
  await step("a counter starts again after its time is up", async () => {
    assert.equal((await op({ op: "reserve", name: "race", key: "short", amount: 50, limit: 50, ttl: 1 })).ok, true);
    assert.equal((await op({ op: "reserve", name: "race", key: "short", amount: 1, limit: 50, ttl: 1 })).ok, false);
    await new Promise((r) => setTimeout(r, 1200));
    assert.deepEqual(await op({ op: "reserve", name: "race", key: "short", amount: 1, limit: 50, ttl: 1 }), { ok: true, used: 1 });
  });
  await step("the whole limiter: 40 callers at once against one total budget", async () => {
    const r = await forty((i) => call({ name: "total", user: `u${i}`, total: 550 }));
    const open = r.filter((x) => x.status === 200);
    const { reserved, body } = await open[0].json();
    assert.equal(body.max_tokens, 100);
    assert.equal(open.length, Math.floor(550 / reserved));
    for (const x of r) if (x.status !== 200) assert.equal((await x.json()).error, "budget_exhausted");
  });
  await step("settling to the real usage lets many more through the same budget", async () => {
    let open = 0;
    for (let i = 0; i < 20; i++) if ((await call({ name: "settle", user: `u${i}`, total: 550, settle: 1 })).status === 200) open++;
    assert.equal(open, 20);
  });
  await step("the per-IP limit reads Cloudflare's own header", async () => {
    const from = async (ip) => (await call({ name: "ip", user: "u", ip: 1 }, { "cf-connecting-ip": ip })).status;
    assert.deepEqual([await from("203.0.113.1"), await from("203.0.113.1"), await from("203.0.113.1"), await from("203.0.113.1"), await from("203.0.113.2")], [200, 200, 200, 429, 200]);
  });
  await step("control: the KV store, which can't add atomically, does overspend here, so this test can see a race", async () => {
    let worst = 0;
    for (let round = 0; round < 10; round++) worst = Math.max(worst, (await forty(() => op({ op: "reserve", store: "kv", key: `k${round}`, amount: 10, limit: 50 }))).filter((x) => x.ok).length);
    assert.ok(worst > 5, `expected more than 5, saw ${worst}`);
  });
  console.log(`\n${passed} checks passed in workerd`);
} finally {
  await mf.dispose();
}
