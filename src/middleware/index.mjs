// meterlock: a small limiter for a route that calls a paid AI API.
//
// It sits in front of the call and answers one question: may this caller spend money right now? It checks, in order:
// the clock, who the caller is, the request size, the model, max_tokens, an optional bot check, a per-IP and a
// per-user request limit, and a daily budget per user and in total. It reserves the worst case before the paid call
// and settles to the real usage after it. When the budget store can't be reached it says no (fail closed).
//
// No dependencies and no Node-only imports: it runs in Supabase edge functions (Deno), Cloudflare Workers, Vercel and
// Next.js route handlers, Netlify, and Node or Express. Copy this file and the store you use into your app if you like.

const DAY_MS = 86_400_000;
const MAX_ID = 200;

// The one header each platform sets itself and a caller can't forge on that platform. Nothing else is trusted.
// - cloudflare: CF-Connecting-IP (Cloudflare replaces any copy the client sends).
// - vercel: x-vercel-forwarded-for (Vercel overwrites x-forwarded-for too, but a proxy in front of Vercel can change
//   that one; this one is set by Vercel's own edge).
// - netlify: x-nf-client-connection-ip (the only client-IP header Netlify says it keeps stable).
// - node: the socket's address (ctx.ip); with trustProxyHops: n, the entry n places from the right of X-Forwarded-For.
// - supabase: Supabase documents no client-IP header for edge functions, so none is trusted: anonymous callers share
//   the "ip:unknown" bucket, and signed-in callers get the per-user limit only.
// The platform is never guessed from the headers: on a plain Node server anyone can send CF-Connecting-IP.
export const IP_HEADERS = Object.freeze({ cloudflare: "cf-connecting-ip", vercel: "x-vercel-forwarded-for", netlify: "x-nf-client-connection-ip" });
const PLATFORMS = new Set(["cloudflare", "vercel", "netlify", "node", "supabase", "other"]);
// The fields providers read as "most tokens to write". Gemini's sits under generationConfig.
const TOKEN_FIELDS = ["max_tokens", "max_completion_tokens", "max_output_tokens", "generationConfig.maxOutputTokens"];

export class MeterlockConfigError extends Error {}

/**
 * createGuard(options) -> { begin(request, ctx), express(opts) }
 * Options (all numbers are per window or per UTC day):
 *   store            required. memoryStore(), supabaseStore(), upstashStore(), durableObjectStore() or kvStore().
 *   platform         required. "cloudflare" | "vercel" | "netlify" | "node" | "supabase" | "other".
 *   models           required. The models callers may use; the first is the default.
 *   maxTokens        most output tokens per call (default 1024). Larger asks are lowered to this.
 *   maxBodyBytes     largest request body (default 32768).
 *   perUser          { requests, windowSeconds } (default 20 a minute). false turns it off.
 *   perIp            { requests, windowSeconds } (default 30 a minute). false turns it off.
 *   budget           { perUserDaily, totalDaily } in tokens, or micro-dollars when prices is set.
 *   prices           optional { model: [inputUsdPerMillion, outputUsdPerMillion] }: budgets become micro-dollars.
 *   requireUser      default true: no user id, no call.
 *   botCheck         optional async (request, ctx) => boolean. false or a throw means no.
 *   serviceKeys      optional secrets for your own server-to-server callers (header x-meterlock-service-key).
 *   trustProxyHops   node only: how many proxies you run in front of the app (default 0).
 *   storeTimeoutMs   default 2000. A slower store counts as unreachable.
 *   acceptRaces      must be true to use a store that can't add atomically (Cloudflare KV).
 *   now              clock, for tests (default Date.now).
 */
export function createGuard(options = {}) {
  const o = { maxTokens: 1024, maxBodyBytes: 32_768, perUser: { requests: 20, windowSeconds: 60 }, perIp: { requests: 30, windowSeconds: 60 }, requireUser: true, storeTimeoutMs: 2000, trustProxyHops: 0, serviceKeys: [], now: Date.now, ...options };
  const fail = (m) => { throw new MeterlockConfigError(`meterlock: ${m}`); };
  if (!o.store || typeof o.store.reserve !== "function" || typeof o.store.adjust !== "function") fail("options.store is required (memoryStore(), supabaseStore(), ...)");
  if (!PLATFORMS.has(o.platform)) fail(`options.platform must be one of ${[...PLATFORMS].join(", ")}`);
  if (!Array.isArray(o.models) || o.models.length === 0 || !o.models.every((m) => typeof m === "string" && m)) fail("options.models must list at least one model");
  if (!posInt(o.maxTokens) || !posInt(o.maxBodyBytes)) fail("maxTokens and maxBodyBytes must be positive whole numbers");
  for (const k of ["perUser", "perIp"]) if (o[k] !== false && !(posInt(o[k]?.requests) && posInt(o[k]?.windowSeconds))) fail(`${k} needs { requests, windowSeconds } as positive whole numbers, or false`);
  if (!o.budget || !posInt(o.budget.perUserDaily) || !posInt(o.budget.totalDaily)) fail("budget needs { perUserDaily, totalDaily } as positive whole numbers");
  if (o.prices) for (const m of o.models) if (!Array.isArray(o.prices[m]) || !o.prices[m].every((p) => Number.isFinite(p) && p >= 0)) fail(`prices has no [input, output] for model ${m}`);
  if (o.store.atomic !== true && o.acceptRaces !== true) fail("this store can't add atomically, so parallel calls can overspend the budget; use another store or set acceptRaces: true");
  if (!Number.isInteger(o.trustProxyHops) || o.trustProxyHops < 0) fail("trustProxyHops must be a whole number");
  if (o.trustProxyHops && o.platform !== "node") fail("trustProxyHops is for platform: node only");
  const models = new Set(o.models);
  const serviceKeys = o.serviceKeys.filter((k) => typeof k === "string" && k.length >= 16);
  if (serviceKeys.length !== o.serviceKeys.length) fail("each service key must be a string of at least 16 characters");

  let highWater = 0; // the latest time seen: a clock that jumps back can't reopen a used window or day
  const store = guarded(o.store, o.storeTimeoutMs);

  async function begin(request, ctx = {}) {
    const t = Number(o.now());
    if (!Number.isFinite(t) || t <= 0) return deny(503, "clock_unavailable", "The server clock gave no usable time.");
    if (t > highWater) highWater = t;
    const nowMs = highWater;
    const headers = headersOf(request);

    // Who is asking. A service key (compared in constant time) stands in for a user id.
    let who = null;
    const sk = headers.get("x-meterlock-service-key");
    if (sk && serviceKeys.length) {
      let hit = -1;
      for (let i = 0; i < serviceKeys.length; i++) if ((await safeEqual(sk, serviceKeys[i])) && hit < 0) hit = i;
      if (hit >= 0) who = `service:${hit}`;
    }
    if (!who && ctx.userId != null) {
      const id = String(ctx.userId);
      if (!id || id.length > MAX_ID) return deny(400, "bad_user_id", "The user id is empty or too long.");
      who = `user:${id}`;
    }
    if (!who && o.requireUser) return deny(401, "sign_in_required", "Sign in to use this.");
    if (!who) who = "anonymous";

    // The body: size first, then JSON.
    const read = await readBody(request, ctx, o.maxBodyBytes);
    if (read.error) return deny(read.status, read.error, read.message);
    const body = read.body;

    // The model: only from the list.
    const model = ctx.model ?? body.model ?? o.models[0];
    if (typeof model !== "string" || !models.has(model)) return deny(400, "model_not_allowed", "That model isn't allowed here.");
    if (ctx.model == null) body.model = model;

    // Output tokens: lowered to the cap, and set when missing. n > 1 would multiply the cost, so it's held at 1.
    let present = false;
    for (const f of TOKEN_FIELDS) {
      const v = getPath(body, f);
      if (v === undefined) continue;
      if (!posInt(v)) return deny(400, "bad_max_tokens", `${f} must be a positive whole number.`);
      if (v > o.maxTokens) setPath(body, f, o.maxTokens);
      present = true;
    }
    if (!present) setPath(body, o.tokenField ?? "max_tokens", o.maxTokens);
    if (body.n !== undefined && body.n !== 1) body.n = 1;

    if (o.botCheck) {
      let pass = false;
      try {
        pass = (await withTimeout(Promise.resolve(o.botCheck(request, { ...ctx, body })), o.storeTimeoutMs)) === true;
      } catch {}
      if (!pass) return deny(403, "bot_check_failed", "The bot check didn't pass.");
    }

    try {
      // Request limits: strangers by IP first, then the signed-in user.
      // With no trusted address, anonymous callers share one bucket; a known user or service is limited per user only,
      // so one shared bucket can't cap every signed-in user together.
      const ip = o.perIp ? clientIp(o.platform, headers, ctx, o.trustProxyHops) : null;
      if (o.perIp && (ip || who === "anonymous")) {
        const r = await windowHit(store, `ip:${ip ?? "unknown"}`, o.perIp, nowMs);
        if (!r.ok) return deny(429, "too_many_requests", "Too many requests from this address. Try again soon.", r.retryAfter);
      }
      if (o.perUser && who !== "anonymous") {
        const r = await windowHit(store, who, o.perUser, nowMs);
        if (!r.ok) return deny(429, "too_many_requests", "Too many requests. Try again soon.", r.retryAfter);
      }

      // Budget: reserve the worst case now (the whole body as input plus the full output cap), settle later.
      const inputGuess = Math.ceil(read.bytes / 4);
      const estimate = cost(o.prices, model, inputGuess, o.maxTokens);
      const day = Math.floor(nowMs / DAY_MS);
      const untilTomorrow = Math.ceil(((day + 1) * DAY_MS - nowMs) / 1000);
      const userKey = `budget:${who}:${day}`;
      const totalKey = `budget:total:${day}`;
      const u = await store.reserve(userKey, estimate, o.budget.perUserDaily, 2 * 86_400);
      if (!u.ok) return deny(429, "budget_exhausted", "Today's limit for this account is used up. It resets at midnight UTC.", untilTomorrow);
      const all = await store.reserve(totalKey, estimate, o.budget.totalDaily, 2 * 86_400);
      if (!all.ok) {
        await store.adjust(userKey, -estimate, 2 * 86_400);
        return deny(503, "budget_exhausted", "This service has reached today's spending limit. It resets at midnight UTC.", untilTomorrow);
      }

      let settled = false;
      return {
        ok: true,
        body,
        model,
        who,
        reserved: estimate,
        // usage: { inputTokens, outputTokens } from the provider's reply. Called with nothing (a failed or aborted
        // call), the reservation stays spent: a caller can't get money back by cutting the connection.
        async settle(usage) {
          if (settled) return { ok: false, reason: "already settled" };
          settled = true;
          const i = Number(usage?.inputTokens), out = Number(usage?.outputTokens);
          if (!Number.isFinite(i) || !Number.isFinite(out) || i < 0 || out < 0) return { ok: false, reason: "no usage given; the reservation stays" };
          const delta = cost(o.prices, model, i, out) - estimate;
          if (delta === 0) return { ok: true, delta };
          try {
            await store.adjust(userKey, delta, 2 * 86_400);
            await store.adjust(totalKey, delta, 2 * 86_400);
          } catch (e) {
            return { ok: false, reason: `the budget store didn't take the update: ${e.message}` };
          }
          return { ok: true, delta };
        },
      };
    } catch (e) {
      return deny(503, "budget_store_unreachable", "The spending limit can't be checked right now, so the request was refused. Try again soon.", undefined, e);
    }
  }

  // Express or Connect: app.post("/api/chat", express.json({ limit: "32kb" }), guard.express({ getUser }), handler).
  // The handler reads req.meterlock.body and calls req.meterlock.settle(usage).
  function express({ getUser } = {}) {
    return async (req, res, next) => {
      try {
        const gate = await begin({ headers: req.headers }, { userId: getUser ? await getUser(req) : undefined, body: req.body, ip: req.socket?.remoteAddress });
        if (!gate.ok) {
          if (gate.retryAfter) res.setHeader("retry-after", String(gate.retryAfter));
          res.status(gate.status).json({ error: gate.error, message: gate.message });
          return;
        }
        req.meterlock = gate;
        next();
      } catch (e) {
        next(e);
      }
    };
  }

  return { begin, express };
}

// ---------- helpers

const posInt = (v) => Number.isInteger(v) && v > 0;

function deny(status, error, message, retryAfter, cause) {
  return {
    ok: false,
    status,
    error,
    message,
    retryAfter,
    cause,
    response() {
      const h = { "content-type": "application/json", "cache-control": "no-store" };
      if (retryAfter) h["retry-after"] = String(retryAfter);
      return new Response(JSON.stringify({ error, message }), { status, headers: h });
    },
  };
}

// Tokens, or micro-dollars when prices are set (a price per million tokens is the same number as micro-dollars per token).
function cost(prices, model, inTok, outTok) {
  if (!prices) return Math.ceil(inTok + outTok);
  const [pi, po] = prices[model];
  return Math.ceil(inTok * pi + outTok * po);
}

async function windowHit(store, who, limit, nowMs) {
  const win = Math.floor(nowMs / (limit.windowSeconds * 1000));
  const r = await store.reserve(`rate:${who}:${limit.windowSeconds}:${win}`, 1, limit.requests, limit.windowSeconds * 2);
  return { ok: r.ok, retryAfter: Math.max(1, Math.ceil(((win + 1) * limit.windowSeconds * 1000 - nowMs) / 1000)) };
}

function headersOf(request) {
  const h = request?.headers;
  if (h && typeof h.get === "function") return h;
  const out = new Headers();
  if (h && typeof h === "object") for (const [k, v] of Object.entries(h)) if (typeof v === "string") out.set(k, v);
  return out;
}

const IPV4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
// IPv4 as is; IPv6 cut to its /64, since one home or server gets a whole /64 and could rotate through it.
export function normaliseIp(raw) {
  if (typeof raw !== "string") return null;
  let s = raw.trim().toLowerCase();
  if (s.startsWith("::ffff:") && IPV4.test(s.slice(7))) s = s.slice(7);
  const v4 = IPV4.exec(s);
  if (v4) return v4.slice(1).every((n) => Number(n) <= 255) ? s : null;
  if (!/^[0-9a-f:]{2,39}$/.test(s) || (s.match(/::/g) || []).length > 1) return null;
  const [head, tail = ""] = s.split("::");
  const a = head ? head.split(":") : [], b = s.includes("::") && tail ? tail.split(":") : [];
  const fill = s.includes("::") ? 8 - a.length - b.length : 0;
  const parts = [...a, ...Array(fill).fill("0"), ...b];
  if (parts.length !== 8 || !parts.every((p) => /^[0-9a-f]{1,4}$/.test(p))) return null;
  return `${parts.slice(0, 4).map((p) => p.replace(/^0+(?=.)/, "")).join(":")}::/64`;
}

export function clientIp(platform, headers, ctx = {}, hops = 0) {
  if (IP_HEADERS[platform]) return normaliseIp((headers.get(IP_HEADERS[platform]) || "").split(",")[0]);
  if (platform === "node") {
    if (hops > 0) {
      const list = (headers.get("x-forwarded-for") || "").split(",").map((x) => x.trim()).filter(Boolean);
      return list.length >= hops ? normaliseIp(list[list.length - hops]) : null;
    }
    return normaliseIp(ctx.ip);
  }
  return null;
}

async function readBody(request, ctx, max) {
  const tooBig = { status: 413, error: "body_too_large", message: "The request is too large." };
  if (ctx.body !== undefined) {
    let text;
    try {
      text = typeof ctx.body === "string" ? ctx.body : JSON.stringify(ctx.body);
    } catch {
      return { status: 400, error: "bad_json", message: "The request body isn't JSON." };
    }
    const bytes = new TextEncoder().encode(text ?? "").length;
    if (bytes > max) return tooBig;
    return parse(text, bytes);
  }
  const declared = Number(headersOf(request).get("content-length"));
  if (Number.isFinite(declared) && declared > max) return tooBig;
  const stream = request?.body;
  if (!stream || typeof stream.getReader !== "function") return { status: 400, error: "bad_json", message: "The request has no body." };
  const reader = stream.getReader();
  const chunks = [];
  let bytes = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    if (bytes > max) {
      try { await reader.cancel(); } catch {}
      return tooBig;
    }
    chunks.push(value);
  }
  const all = new Uint8Array(bytes);
  let at = 0;
  for (const c of chunks) { all.set(c, at); at += c.byteLength; }
  return parse(new TextDecoder().decode(all), bytes);
}

function parse(text, bytes) {
  try {
    const body = JSON.parse(text);
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error();
    return { body: structuredClone(body), bytes };
  } catch {
    return { status: 400, error: "bad_json", message: "The request body must be a JSON object." };
  }
}

const getPath = (obj, path) => path.split(".").reduce((v, k) => (v && typeof v === "object" && Object.hasOwn(v, k) ? v[k] : undefined), obj);
function setPath(obj, path, value) {
  const keys = path.split(".");
  let cur = obj;
  for (const k of keys.slice(0, -1)) {
    if (!cur[k] || typeof cur[k] !== "object") cur[k] = {};
    cur = cur[k];
  }
  cur[keys.at(-1)] = value;
}

function withTimeout(promise, ms) {
  let timer;
  return Promise.race([promise, new Promise((_, rej) => { timer = setTimeout(() => rej(new Error(`no answer in ${ms} ms`)), ms); })]).finally(() => clearTimeout(timer));
}

// Every store call: a time limit, and a check that the answer makes sense. Anything else throws, and begin() refuses.
function guarded(store, ms) {
  return {
    async reserve(key, amount, limit, ttl) {
      const r = await withTimeout(Promise.resolve().then(() => store.reserve(key, amount, limit, ttl)), ms);
      if (!r || typeof r.ok !== "boolean" || !Number.isFinite(r.used)) throw new Error("the budget store gave an answer it can't read");
      return r;
    },
    async adjust(key, delta, ttl) {
      await withTimeout(Promise.resolve().then(() => store.adjust(key, delta, ttl)), ms);
    },
  };
}

// Constant-time comparison of two secrets: both are hashed first, so length and content don't change the time taken.
export async function safeEqual(a, b) {
  const enc = new TextEncoder();
  const [x, y] = await Promise.all([crypto.subtle.digest("SHA-256", enc.encode(String(a))), crypto.subtle.digest("SHA-256", enc.encode(String(b)))]);
  const u = new Uint8Array(x), v = new Uint8Array(y);
  let diff = 0;
  for (let i = 0; i < u.length; i++) diff |= u[i] ^ v[i];
  return diff === 0;
}

// A ready-made botCheck for Cloudflare Turnstile. The page sends the widget's token in the cf-turnstile-response
// header or the body field of the same name; this asks Cloudflare whether it's real.
export function turnstileCheck({ secret, url = "https://challenges.cloudflare.com/turnstile/v0/siteverify", fetchFn = globalThis.fetch } = {}) {
  if (typeof secret !== "string" || !secret) throw new MeterlockConfigError("meterlock: turnstileCheck needs the secret key");
  return async (request, ctx) => {
    const token = headersOf(request).get("cf-turnstile-response") ?? ctx.body?.["cf-turnstile-response"];
    if (typeof token !== "string" || !token || token.length > 4096) return false;
    if (ctx.body) delete ctx.body["cf-turnstile-response"];
    const form = new URLSearchParams({ secret, response: token });
    const r = await fetchFn(url, { method: "POST", body: form });
    if (!r.ok) return false;
    const j = await r.json();
    return j?.success === true;
  };
}

export { memoryStore } from "./stores/memory.mjs";
export { supabaseStore } from "./stores/supabase.mjs";
export { upstashStore } from "./stores/upstash.mjs";
export { kvStore } from "./stores/cloudflare-kv.mjs";
export { durableObjectStore, MeterlockCounter } from "./stores/durable-object.mjs";
