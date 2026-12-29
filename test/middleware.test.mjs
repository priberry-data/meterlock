import { test } from "node:test";
import assert from "node:assert/strict";
import { createGuard, memoryStore, upstashStore, supabaseStore, kvStore, durableObjectStore, MeterlockCounter, clientIp, normaliseIp, safeEqual, turnstileCheck, MeterlockConfigError } from "../src/middleware/index.mjs";
import { fakeUpstash, fakeSupabase, fakeProvider, fakeDoNamespace, fakeKv, listen } from "./fakes.mjs";

const base = (over = {}) => ({ store: memoryStore(), platform: "cloudflare", models: ["small-model", "big-model"], maxTokens: 100, budget: { perUserDaily: 1000, totalDaily: 10_000 }, perUser: { requests: 1000, windowSeconds: 60 }, perIp: false, ...over });
const req = (body, headers = {}) => new Request("https://app.test/api/chat", { method: "POST", headers: { "content-type": "application/json", ...headers }, body: typeof body === "string" ? body : JSON.stringify(body) });
const msg = { messages: [{ role: "user", content: "hi" }] };

// ---------- The budget under parallel calls: the reserve must be atomic in every atomic store.

async function raceBudget(store, n = 40) {
  // Each call reserves ceil(bytes/4) + 100 tokens; the budget fits exactly 5 calls' worth.
  const body = JSON.stringify(msg);
  const each = Math.ceil(new TextEncoder().encode(body).length / 4) + 100;
  const guard = createGuard(base({ store, budget: { perUserDaily: each * 5, totalDaily: 1_000_000 }, acceptRaces: true }));
  const gates = await Promise.all(Array.from({ length: n }, () => guard.begin(req(body), { userId: "u1" })));
  return { passed: gates.filter((g) => g.ok).length, each };
}

test("budget race: memory store lets exactly the budget through", async () => {
  const { passed } = await raceBudget(memoryStore());
  assert.equal(passed, 5);
});

test("budget race: Upstash-style store (local fake server) lets exactly the budget through", async () => {
  const up = await fakeUpstash();
  try {
    const { passed } = await raceBudget(upstashStore({ url: up.url, token: "test-token" }));
    assert.equal(passed, 5);
  } finally { await up.close(); }
});

test("budget race: Supabase store (local fake PostgREST) lets exactly the budget through", async () => {
  const sb = await fakeSupabase();
  try {
    const { passed } = await raceBudget(supabaseStore({ url: sb.url, serviceKey: "test-service-key" }));
    assert.equal(passed, 5);
  } finally { await sb.close(); }
});

test("budget race: Durable Object store serialises calls even though its storage awaits", async () => {
  const ns = fakeDoNamespace(MeterlockCounter);
  const { passed } = await raceBudget(durableObjectStore(ns));
  assert.equal(passed, 5);
});

test("the race test has teeth: KV's read-then-write overspends under the same load", async () => {
  const { passed } = await raceBudget(kvStore(fakeKv()));
  assert.ok(passed > 5, `expected KV to overspend, it let ${passed} through`);
});

test("a store that can't add atomically is refused unless acceptRaces is set", () => {
  assert.throws(() => createGuard(base({ store: kvStore(fakeKv()) })), MeterlockConfigError);
  assert.doesNotThrow(() => createGuard(base({ store: kvStore(fakeKv()), acceptRaces: true })));
});

test("request-limit race: 50 parallel calls against a limit of 7 let 7 through", async () => {
  const guard = createGuard(base({ perUser: { requests: 7, windowSeconds: 60 } }));
  const gates = await Promise.all(Array.from({ length: 50 }, () => guard.begin(req(msg), { userId: "u1" })));
  assert.equal(gates.filter((g) => g.ok).length, 7);
  const denied = gates.find((g) => !g.ok);
  assert.equal(denied.status, 429);
  assert.ok(denied.retryAfter >= 1);
});

test("a refused total budget hands back the user's reservation", async () => {
  const store = memoryStore();
  const guard = createGuard(base({ store, budget: { perUserDaily: 10_000, totalDaily: 50 } }));
  const g = await guard.begin(req(msg), { userId: "u1" });
  assert.equal(g.ok, false);
  assert.equal(g.error, "budget_exhausted");
  const day = Math.floor(Date.now() / 86_400_000);
  assert.equal(store.peek(`budget:user:u1:${day}`), 0);
});

// ---------- Fail closed

for (const mode of ["error", "garbage", "hang"]) {
  test(`fail closed: an Upstash store that answers "${mode}" means no call`, async () => {
    const up = await fakeUpstash();
    up.mode.value = mode;
    try {
      const guard = createGuard(base({ store: upstashStore({ url: up.url, token: "test-token" }), storeTimeoutMs: 300 }));
      const g = await guard.begin(req(msg), { userId: "u1" });
      assert.equal(g.ok, false);
      assert.equal(g.status, 503);
      assert.equal(g.error, "budget_store_unreachable");
      const r = g.response();
      assert.equal(r.status, 503);
      assert.match(await r.text(), /can't be checked/);
    } finally { up.server.closeAllConnections?.(); await up.close(); }
  });
}

test("fail closed: an unreachable address, a throwing store and a store that returns NaN all refuse", async () => {
  const dead = upstashStore({ url: "http://127.0.0.1:9", token: "t" });
  const throwing = { atomic: true, reserve() { throw new Error("boom"); }, adjust() {} };
  const nan = { atomic: true, async reserve() { return { ok: true, used: NaN }; }, async adjust() {} };
  for (const store of [dead, throwing, nan]) {
    const g = await createGuard(base({ store, storeTimeoutMs: 500 })).begin(req(msg), { userId: "u1" });
    assert.equal(g.ok, false);
    assert.equal(g.status, 503);
  }
});

test("fail closed: a Supabase store with the wrong key refuses (401 from the server)", async () => {
  const sb = await fakeSupabase();
  try {
    const g = await createGuard(base({ store: supabaseStore({ url: sb.url, serviceKey: "wrong" }) })).begin(req(msg), { userId: "u1" });
    assert.equal(g.status, 503);
  } finally { await sb.close(); }
});

// ---------- The clock

test("clock moving backwards a day doesn't reopen a spent budget", async () => {
  let t = Date.UTC(2026, 11, 22, 12);
  const store = memoryStore({ now: () => t });
  const body = JSON.stringify(msg);
  const each = Math.ceil(body.length / 4) + 100;
  const guard = createGuard(base({ store, now: () => t, budget: { perUserDaily: each * 2, totalDaily: 1e6 } }));
  assert.ok((await guard.begin(req(body), { userId: "u1" })).ok);
  assert.ok((await guard.begin(req(body), { userId: "u1" })).ok);
  assert.equal((await guard.begin(req(body), { userId: "u1" })).ok, false);
  t -= 86_400_000; // the clock jumps back to yesterday
  assert.equal((await guard.begin(req(body), { userId: "u1" })).ok, false);
});

test("clock moving backwards doesn't reopen a used request window", async () => {
  let t = Date.UTC(2026, 11, 22, 12, 0, 30);
  const guard = createGuard(base({ now: () => t, perUser: { requests: 2, windowSeconds: 60 } }));
  assert.ok((await guard.begin(req(msg), { userId: "u1" })).ok);
  assert.ok((await guard.begin(req(msg), { userId: "u1" })).ok);
  t -= 120_000;
  assert.equal((await guard.begin(req(msg), { userId: "u1" })).ok, false);
});

test("a broken clock (NaN, 0) refuses", async () => {
  for (const v of [NaN, 0, -5, Infinity]) {
    const g = await createGuard(base({ now: () => v })).begin(req(msg), { userId: "u1" });
    assert.equal(g.ok, false);
    assert.equal(g.status, 503);
  }
});

// ---------- Client IP: only the platform's own header

test("spoofed IP headers: each platform trusts only its own header", () => {
  const h = new Headers({ "cf-connecting-ip": "203.0.113.9", "x-forwarded-for": "198.51.100.1", "x-real-ip": "198.51.100.2", "x-vercel-forwarded-for": "192.0.2.7", "x-nf-client-connection-ip": "192.0.2.8", "true-client-ip": "198.51.100.3" });
  assert.equal(clientIp("cloudflare", h), "203.0.113.9");
  assert.equal(clientIp("vercel", h), "192.0.2.7");
  assert.equal(clientIp("netlify", h), "192.0.2.8");
  // On Node and Supabase a client can send any of these, so none is read.
  assert.equal(clientIp("node", h, { ip: "10.0.0.5" }), "10.0.0.5");
  assert.equal(clientIp("supabase", h), null);
  assert.equal(clientIp("other", h), null);
});

test("spoofed IP: on Node behind one proxy, the right-most X-Forwarded-For entry is used, not the first", () => {
  const h = new Headers({ "x-forwarded-for": "6.6.6.6, 198.51.100.20" }); // the client wrote 6.6.6.6; the proxy added the real one
  assert.equal(clientIp("node", h, { ip: "10.0.0.1" }, 1), "198.51.100.20");
  assert.equal(clientIp("node", new Headers({ "x-forwarded-for": "" }), {}, 1), null);
});

test("spoofed IP: rotating a forged header doesn't escape the per-IP limit on Node", async () => {
  const guard = createGuard(base({ platform: "node", perIp: { requests: 3, windowSeconds: 60 }, requireUser: false }));
  let ok = 0;
  for (let i = 0; i < 10; i++) if ((await guard.begin(req(msg, { "cf-connecting-ip": `203.0.113.${i}`, "x-forwarded-for": `198.51.100.${i}` }), { ip: "10.1.1.1" })).ok) ok++;
  assert.equal(ok, 3);
});

test("spoofed IP: with no trusted address (Supabase), strangers share one bucket instead of getting unlimited", async () => {
  const guard = createGuard(base({ platform: "supabase", perIp: { requests: 3, windowSeconds: 60 }, requireUser: false }));
  let ok = 0;
  for (let i = 0; i < 10; i++) if ((await guard.begin(req(msg, { "x-forwarded-for": `198.51.100.${i}` }))).ok) ok++;
  assert.equal(ok, 3);
});

test("no trusted address (Supabase): 40 signed-in users in one minute all pass; the shared bucket is for strangers only", async () => {
  const guard = createGuard(base({ platform: "supabase", perIp: { requests: 3, windowSeconds: 60 }, perUser: { requests: 5, windowSeconds: 60 } }));
  const gates = await Promise.all(Array.from({ length: 40 }, (_, i) => guard.begin(req(msg), { userId: `user-${i}` })));
  assert.equal(gates.filter((g) => g.ok).length, 40);
  let mine = 0;
  for (let i = 0; i < 8; i++) if ((await guard.begin(req(msg), { userId: "user-0" })).ok) mine++;
  assert.equal(mine, 4); // one of user-0's 5 went in the 40 above
});

test("IPv6 addresses share a /64 bucket; junk isn't an address", () => {
  assert.equal(normaliseIp("2001:db8:1:2:aaaa::1"), "2001:db8:1:2::/64");
  assert.equal(normaliseIp("2001:db8:1:2:bbbb:cccc:dddd:eeee"), "2001:db8:1:2::/64");
  assert.equal(normaliseIp("::ffff:192.0.2.1"), "192.0.2.1");
  for (const bad of ["999.1.1.1", "evil", "1.2.3.4; DROP", "", null, "1::2::3"]) assert.equal(normaliseIp(bad), null);
});

test("the platform is required and never guessed", () => {
  assert.throws(() => createGuard(base({ platform: undefined })), /platform/);
  assert.throws(() => createGuard(base({ platform: "vercel", trustProxyHops: 1 })), /node only/);
});

// ---------- The request itself

test("no user id, no call (by default)", async () => {
  const g = await createGuard(base()).begin(req(msg));
  assert.equal(g.status, 401);
});

test("an oversized body is refused before it is read in full, whatever content-length says", async () => {
  const guard = createGuard(base({ maxBodyBytes: 1000 }));
  assert.equal((await guard.begin(req({ messages: [{ role: "user", content: "a".repeat(5000) }]}), { userId: "u" })).status, 413);
  const lying = new Request("https://app.test/", { method: "POST", headers: { "content-length": "10" }, body: JSON.stringify({ messages: [{ content: "a".repeat(5000) }] }) });
  assert.equal((await guard.begin(lying, { userId: "u" })).status, 413);
  assert.equal((await guard.begin(req("not json"), { userId: "u" })).status, 400);
  assert.equal((await guard.begin(req("[1,2]"), { userId: "u" })).status, 400);
});

test("models outside the list are refused; a missing model gets the first one", async () => {
  const guard = createGuard(base());
  assert.equal((await guard.begin(req({ ...msg, model: "most-expensive-model" }), { userId: "u" })).error, "model_not_allowed");
  assert.equal((await guard.begin(req({ ...msg, model: ["small-model"] }), { userId: "u" })).error, "model_not_allowed");
  const g = await guard.begin(req(msg), { userId: "u" });
  assert.equal(g.body.model, "small-model");
});

test("max_tokens is lowered to the cap or set when missing; n is held at 1; Gemini's field is covered", async () => {
  const guard = createGuard(base());
  assert.equal((await guard.begin(req({ ...msg, max_tokens: 1e6 }), { userId: "u" })).body.max_tokens, 100);
  assert.equal((await guard.begin(req(msg), { userId: "u" })).body.max_tokens, 100);
  assert.equal((await guard.begin(req({ ...msg, n: 50 }), { userId: "u" })).body.n, 1);
  assert.equal((await guard.begin(req({ ...msg, max_tokens: "lots" }), { userId: "u" })).status, 400);
  const gem = await guard.begin(req({ contents: [], generationConfig: { maxOutputTokens: 99999 } }), { userId: "u" });
  assert.equal(gem.body.generationConfig.maxOutputTokens, 100);
});

test("settle charges the real usage; a second settle and a settle with no usage change nothing", async () => {
  const store = memoryStore();
  const guard = createGuard(base({ store }));
  const g = await guard.begin(req(msg), { userId: "u1" });
  const day = Math.floor(Date.now() / 86_400_000);
  assert.equal(store.peek(`budget:user:u1:${day}`), g.reserved);
  assert.deepEqual(await g.settle({ inputTokens: 10, outputTokens: 5 }), { ok: true, delta: 15 - g.reserved });
  assert.equal(store.peek(`budget:user:u1:${day}`), 15);
  assert.equal((await g.settle({ inputTokens: 0, outputTokens: 0 })).ok, false);
  assert.equal(store.peek(`budget:user:u1:${day}`), 15);
  const g2 = await guard.begin(req(msg), { userId: "u2" });
  assert.equal((await g2.settle()).ok, false);
  assert.equal(store.peek(`budget:user:u2:${day}`), g2.reserved);
});

test("prices turn the budget into micro-dollars", async () => {
  const store = memoryStore();
  const guard = createGuard(base({ store, prices: { "small-model": [0.15, 0.6], "big-model": [5, 15] }, budget: { perUserDaily: 2000, totalDaily: 1e6 } }));
  const g = await guard.begin(req({ ...msg, model: "big-model" }), { userId: "u" });
  assert.equal(g.ok, true);
  await g.settle({ inputTokens: 100, outputTokens: 50 });
  const day = Math.floor(Date.now() / 86_400_000);
  assert.equal(store.peek(`budget:user:u:${day}`), 100 * 5 + 50 * 15);
  assert.throws(() => createGuard(base({ prices: { "small-model": [1, 1] } })), /prices/);
});

test("bot check: false, a throw or a timeout refuses", async () => {
  for (const botCheck of [async () => false, async () => { throw new Error("x"); }, () => new Promise(() => {}), async () => "yes"]) {
    const g = await createGuard(base({ botCheck, storeTimeoutMs: 200 })).begin(req(msg), { userId: "u" });
    assert.equal(g.status, 403);
  }
  assert.ok((await createGuard(base({ botCheck: async () => true })).begin(req(msg), { userId: "u" })).ok);
});

test("turnstileCheck asks the verify URL (local fake) and strips the token before the provider sees it", async () => {
  const srv = await listen((rq, rs) => {
    let s = "";
    rq.on("data", (d) => (s += d));
    rq.on("end", () => rs.end(JSON.stringify({ success: new URLSearchParams(s).get("response") === "good-token" })));
  });
  try {
    const guard = createGuard(base({ botCheck: turnstileCheck({ secret: "test-secret", url: srv.url }) }));
    const ok = await guard.begin(req({ ...msg, "cf-turnstile-response": "good-token" }), { userId: "u" });
    assert.equal(ok.ok, true);
    assert.equal(ok.body["cf-turnstile-response"], undefined);
    assert.equal((await guard.begin(req({ ...msg, "cf-turnstile-response": "bad" }), { userId: "u" })).status, 403);
    assert.equal((await guard.begin(req(msg), { userId: "u" })).status, 403);
  } finally { await srv.close(); }
});

test("service keys: compared in constant time, must be long, and stand in for a user", async () => {
  assert.equal(await safeEqual("abc", "abc"), true);
  assert.equal(await safeEqual("abc", "abd"), false);
  assert.equal(await safeEqual("abc", "abcd"), false);
  assert.throws(() => createGuard(base({ serviceKeys: ["short"] })), /16 characters/);
  const guard = createGuard(base({ serviceKeys: ["0123456789abcdef-test"] }));
  assert.equal((await guard.begin(req(msg, { "x-meterlock-service-key": "0123456789abcdef-test" }))).who, "service:0");
  assert.equal((await guard.begin(req(msg, { "x-meterlock-service-key": "0123456789abcdef-tesX" }))).status, 401);
});

test("bad config is caught at start-up, not at the first request", () => {
  assert.throws(() => createGuard({}), /store/);
  assert.throws(() => createGuard(base({ models: [] })), /models/);
  assert.throws(() => createGuard(base({ budget: undefined })), /budget/);
  assert.throws(() => createGuard(base({ perUser: { requests: 0, windowSeconds: 60 } })), /perUser/);
});

// ---------- End to end with a fake provider: a bot hammering the route gets only what the budget allows

test("end to end: 100 calls from one user to a local fake provider; only the budget's worth arrive", async () => {
  const provider = await fakeProvider();
  try {
    const store = memoryStore();
    const guard = createGuard(base({ store, budget: { perUserDaily: 600, totalDaily: 1e6 } }));
    const route = async (request) => {
      const gate = await guard.begin(request, { userId: "bot" });
      if (!gate.ok) return gate.response();
      const r = await fetch(provider.url, { method: "POST", body: JSON.stringify(gate.body) });
      const j = await r.json();
      await gate.settle({ inputTokens: j.usage.prompt_tokens, outputTokens: j.usage.completion_tokens });
      return Response.json(j);
    };
    const results = await Promise.all(Array.from({ length: 100 }, () => route(req({ ...msg, model: "small-model", max_tokens: 99999 }))));
    assert.ok(provider.seen.length >= 1 && provider.seen.length <= 6, `provider saw ${provider.seen.length}`);
    assert.ok(provider.seen.every((b) => b.max_tokens === 100));
    assert.ok(results.filter((r) => r.status === 429).length >= 94);
  } finally { await provider.close(); }
});

test("express adapter: refuses with JSON and passes the gate on", async () => {
  const guard = createGuard(base({ platform: "node", perIp: { requests: 1, windowSeconds: 60 } }));
  const mw = guard.express({ getUser: (r) => r.user });
  const mk = () => ({ headers: { "content-type": "application/json" }, body: { ...msg }, socket: { remoteAddress: "10.0.0.9" }, user: "u" });
  const res = () => ({ code: 0, json: null, h: {}, status(c) { this.code = c; return this; }, setHeader(k, v) { this.h[k] = v; }, json(j) { this.json = j; } });
  const r1 = mk(), s1 = res();
  let nexted = false;
  await mw(r1, s1, () => (nexted = true));
  assert.equal(nexted, true);
  assert.equal(r1.meterlock.body.max_tokens, 100);
  const s2 = res();
  await mw(mk(), s2, () => assert.fail("should not pass"));
  assert.equal(s2.code, 429);
  assert.equal(s2.json.error, "too_many_requests");
  assert.ok(s2.h["retry-after"]);
});

test("the middleware has no imports outside its own folder and no node: imports", async () => {
  const fs = await import("node:fs");
  const path = await import("node:path");
  const dir = new URL("../src/middleware/", import.meta.url);
  const files = ["index.mjs", ...fs.readdirSync(new URL("stores/", dir)).map((f) => `stores/${f}`)];
  for (const f of files) {
    const text = fs.readFileSync(new URL(f, dir), "utf8");
    for (const m of text.matchAll(/(?:from|import)\s*\(?\s*["']([^"']+)["']/g)) assert.ok(m[1].startsWith("./"), `${f} imports ${m[1]}`);
    assert.equal(path.extname(f), ".mjs");
  }
});

test("supabaseStore: a new-style secret key goes in the apikey header only; a publishable one is refused", async () => {
  const key = ["sb", "secret", "fakefakefakefakefakefa_12345678"].join("_");
  const sb = await fakeSupabase({ key });
  try {
    const { passed } = await raceBudget(supabaseStore({ url: sb.url, serviceKey: key }));
    assert.ok(passed > 0);
  } finally {
    await sb.close();
  }
  assert.throws(() => supabaseStore({ url: "https://abc.supabase.co", serviceKey: key.replace("secret", "publishable") }), /publishable/);
});
