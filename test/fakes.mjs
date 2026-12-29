// Local stand-ins for the stores' servers and for an AI provider. Nothing here reaches the internet.
import http from "node:http";
import { RESERVE_LUA, ADJUST_LUA } from "../src/middleware/stores/upstash.mjs";

export function listen(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, "127.0.0.1", () => resolve({ server, url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((r) => server.close(r)) }));
  });
}

const readJson = (req) => new Promise((resolve) => {
  let s = "";
  req.on("data", (d) => (s += d));
  req.on("end", () => { try { resolve(JSON.parse(s)); } catch { resolve(null); } });
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// A Redis REST server that knows the two Meterlock scripts. Each script runs start to finish with no await in the
// middle, as Redis runs Lua. Answers are delayed by a random few ms, so client-side calls really interleave.
// mode: "ok" | "error" (500) | "garbage" (200 with nonsense) | "hang"
export async function fakeUpstash({ token = "test-token", mode = { value: "ok" } } = {}) {
  const data = new Map();
  const srv = await listen(async (req, res) => {
    const body = await readJson(req);
    if (mode.value === "hang") return; // never answers
    if (req.headers.authorization !== `Bearer ${token}`) { res.writeHead(401).end(JSON.stringify({ error: "unauthorized" })); return; }
    if (mode.value === "error") { res.writeHead(500).end(JSON.stringify({ error: "down" })); return; }
    if (mode.value === "garbage") { res.writeHead(200).end(JSON.stringify({ result: "OK" })); return; }
    let result;
    if (Array.isArray(body) && body[0] === "EVAL" && body[1] === RESERVE_LUA) {
      const [, , , key, amount, limit] = body;
      const u = data.get(key) ?? 0;
      if (u + Number(amount) > Number(limit)) result = [0, u];
      else { data.set(key, u + Number(amount)); result = [1, u + Number(amount)]; }
    } else if (Array.isArray(body) && body[0] === "EVAL" && body[1] === ADJUST_LUA) {
      const [, , , key, delta] = body;
      data.set(key, Math.max(0, (data.get(key) ?? 0) + Number(delta)));
      result = data.get(key);
    } else { res.writeHead(400).end(JSON.stringify({ error: "unknown command" })); return; }
    await sleep(Math.random() * 5);
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ result }));
  });
  return { ...srv, data, mode };
}

// A PostgREST stand-in for the two SQL functions in migrations/meterlock.sql, with the same results.
export async function fakeSupabase({ key = "test-service-key", mode = { value: "ok" } } = {}) {
  const data = new Map();
  const srv = await listen(async (req, res) => {
    const body = await readJson(req);
    if (mode.value === "hang") return;
    if (req.headers.apikey !== key || req.headers.authorization !== (key.startsWith("sb_") ? undefined : `Bearer ${key}`)) { res.writeHead(401).end("{}"); return; }
    if (mode.value === "error") { res.writeHead(503).end("{}"); return; }
    let out;
    if (req.url === "/rest/v1/rpc/meterlock_reserve") {
      const u = data.get(body.p_key) ?? 0;
      if (body.p_amount > body.p_limit || u + body.p_amount > body.p_limit) out = { ok: false, used: u };
      else { data.set(body.p_key, u + body.p_amount); out = { ok: true, used: u + body.p_amount }; }
    } else if (req.url === "/rest/v1/rpc/meterlock_adjust") {
      data.set(body.p_key, Math.max(0, (data.get(body.p_key) ?? 0) + body.p_delta));
      out = { ok: true, used: data.get(body.p_key) };
    } else { res.writeHead(404).end("{}"); return; }
    await sleep(Math.random() * 5);
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(out));
  });
  return { ...srv, data, mode };
}

// A fake AI provider: answers like OpenAI's chat completions and counts how many calls reached it.
export async function fakeProvider() {
  const seen = [];
  const srv = await listen(async (req, res) => {
    const body = await readJson(req);
    seen.push(body);
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ choices: [{ message: { content: "ok" } }], usage: { prompt_tokens: 10, completion_tokens: Math.min(5, body?.max_tokens ?? 5) } }));
  });
  return { ...srv, seen };
}

// A Durable Object namespace in memory. Storage calls await, so without the object's own queue, calls would interleave.
export function fakeDoNamespace(Klass) {
  const map = new Map();
  const storage = {
    async get(k) { await sleep(Math.random() * 3); return map.get(k); },
    async put(k, v) { await sleep(Math.random() * 3); map.set(k, v); },
    async list() { return new Map(map); },
    async delete(keys) { for (const k of [].concat(keys)) map.delete(k); },
  };
  const obj = new Klass({ storage });
  return {
    idFromName: (n) => n,
    get: () => ({ fetch: (url, init) => obj.fetch(new Request(url, init)) }),
    map,
  };
}

// Cloudflare KV in memory: reads and writes await, as the real one's do, so a read-then-write can race.
export function fakeKv() {
  const map = new Map();
  return {
    async get(k) { await sleep(Math.random() * 3); return map.get(k) ?? null; },
    async put(k, v) { await sleep(Math.random() * 3); map.set(k, v); },
    map,
  };
}
