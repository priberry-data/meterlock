// Where a file makes a paid call: a request to a provider's address, a provider's SDK, or the Vercel AI SDK.
import { esc } from "./project.mjs";

const PROVIDERS = [
  // [id, label, ai?, URL pattern]
  ["openai", "OpenAI", true, /api\.openai\.com/],
  ["anthropic", "Anthropic", true, /api\.anthropic\.com/],
  ["gemini", "Gemini", true, /generativelanguage\.googleapis\.com/],
  ["openrouter", "OpenRouter", true, /openrouter\.ai\/api/],
  ["lovable", "Lovable AI Gateway", true, /ai\.gateway\.lovable\.dev/],
  ["vercel-gateway", "Vercel AI Gateway", true, /ai-gateway\.vercel\.sh/],
  ["groq", "Groq", true, /api\.groq\.com/],
  ["mistral", "Mistral", true, /api\.mistral\.ai/],
  ["together", "Together AI", true, /api\.together\.(?:xyz|ai)/],
  ["deepseek", "DeepSeek", true, /api\.deepseek\.com/],
  ["xai", "xAI", true, /api\.x\.ai/],
  ["perplexity", "Perplexity", true, /api\.perplexity\.ai/],
  ["fireworks", "Fireworks", true, /api\.fireworks\.ai/],
  ["replicate", "Replicate", true, /api\.replicate\.com/],
  ["elevenlabs", "ElevenLabs", true, /api\.elevenlabs\.io/],
  ["cohere", "Cohere", true, /api\.cohere\.(?:ai|com)/],
  ["twilio", "Twilio", false, /api\.twilio\.com/],
  ["resend", "Resend", false, /api\.resend\.com/],
  ["sendgrid", "SendGrid", false, /api\.sendgrid\.com/],
];
export const LABEL = Object.fromEntries(PROVIDERS.map(([id, label]) => [id, label]));
export const IS_AI = Object.fromEntries(PROVIDERS.map(([id, , ai]) => [id, ai]));
Object.assign(LABEL, { ai: "AI provider", google: "Gemini", vertex: "Vertex AI", amazon: "Amazon Bedrock", azure: "Azure OpenAI", "workers-ai": "Cloudflare Workers AI" });
Object.assign(IS_AI, { ai: true, google: true, vertex: true, amazon: true, azure: true, "workers-ai": true });

// Requests a provider doesn't bill per call: lists, account pages, agent settings, asking whether a job is done. Only
// addresses written out in full and known to be free are here; anything else on the same host counts as billed.
const X = "[^/]+";
const NOT_BILLED = {
  openai: [`/v1/models(?:/${X})?`],
  anthropic: [`/v1/models(?:/${X})?`],
  gemini: ["/v1(?:beta)?/models"],
  openrouter: ["/api/v1/(?:models|key|keys|auth/key|credits)"],
  groq: [`/openai/v1/models(?:/${X})?`],
  mistral: [`/v1/models(?:/${X})?`],
  together: ["/v1/models"],
  deepseek: ["(?:/v1)?/models", "/user/balance"],
  xai: ["/v1/models", "/v1/api-key"],
  replicate: [`/v1/predictions/${X}`, `/v1/predictions/${X}/cancel`],
  elevenlabs: ["/v[12]/voices", `/v1/voices/${X}`, "/v1/models", "/v1/user(?:/subscription)?", "/v1/history", "/v1/convai/agents(?:/create)?", `/v1/convai/agents/${X}(?:/link)?`, "/v1/convai/conversations", `/v1/convai/conversations/${X}`],
};
export function billed(provider, url) {
  const m = /^[^/]*(?:\/\/)?[^/]+(\/[^?#]*)?/.exec(url ?? "");
  const p = (m?.[1] ?? "").replace(/\/+$/, "");
  return !p || !(NOT_BILLED[provider] ?? []).some((re) => new RegExp(`^${re}$`).test(p));
}

// SDK clients: the constructor says who, the method call says where.
const SDK_CLIENTS = [
  ["openai", /\bnew\s+(?:OpenAI(?:Api)?|AzureOpenAI)\s*\(/],
  ["anthropic", /\bnew\s+Anthropic\s*\(/],
  ["gemini", /\bnew\s+(?:GoogleGenerativeAI|GoogleGenAI)\s*\(/],
  ["groq", /\bnew\s+Groq\s*\(/],
  ["mistral", /\bnew\s+Mistral(?:Client)?\s*\(/],
  ["together", /\bnew\s+Together\s*\(/],
  ["replicate", /\bnew\s+Replicate\s*\(/],
  ["cohere", /\bnew\s+Cohere(?:Client(?:V2)?)?\s*\(/],
  ["openrouter", /\bnew\s+OpenRouter\s*\(/],
  ["twilio", /\b(?:twilio|Twilio)\s*\(\s*(?:process|Deno|env|[A-Z_]+|accountSid|sid)/],
];
const SDK_CALL = /\.\s*(?:chat\.completions\.(?:create|stream|parse|runTools)|responses\.(?:create|stream|parse)|completions\.create|images\.(?:generate|edit)|embeddings\.create|audio\.(?:speech|transcriptions|translations)\.create|messages\.(?:create|stream)|generateContent(?:Stream)?|models\.generateContent(?:Stream)?|createChatCompletion|createCompletion|createImage|createEmbedding|sendMessage(?:Stream)?|chat(?:Stream)?|run|predictions\.create)\s*\(/g;
// Names too common to count on their own: only on the clients that have them.
const ONLY_ON = [[/^\.\s*run\s*\($/, ["replicate"]], [/^\.\s*chat(?:Stream)?\s*\($/, ["cohere", "mistral", "together"]], [/^\.\s*sendMessage/, ["gemini"]]];

// Vercel AI SDK and similar: the function call is the paid call; the provider comes from the model it is given.
const AI_SDK_CALL = /(?<![\w$.])(?:generateText|streamText|generateObject|streamObject|embed|embedMany|generateImage|experimental_generateImage)\s*\(/g;
const AI_SDK_IMPORT = /from\s+["'](?:npm:|https:\/\/esm\.sh\/)?ai(?:@[^"']*)?["']/;
const AI_SDK_PACKAGE = /^(?:npm:|https:\/\/esm\.sh\/)?@ai-sdk\/([\w-]+)/;
const AI_SDK_IDS = { openai: "openai", anthropic: "anthropic", google: "gemini", "google-vertex": "vertex", mistral: "mistral", groq: "groq", xai: "xai", deepseek: "deepseek", "amazon-bedrock": "amazon", azure: "azure", cohere: "cohere", fireworks: "fireworks", togetherai: "together", perplexity: "perplexity", gateway: "vercel-gateway", elevenlabs: "elevenlabs", replicate: "replicate" };

// TanStack AI: the same, with the provider in the adapter. Only when the function comes from that package.
const TANSTACK_AI = /^(?:npm:)?@tanstack\/ai(?:@[^"']*)?$/, TANSTACK_AI_PACKAGE = /^(?:npm:)?@tanstack\/ai-([a-z]+)/;
const TANSTACK_AI_CALL = /^(?:chat|summarize|rerank|generate(?:Image|Video|Speech|Audio|Transcription|Text|Object)?)$/;
const TANSTACK_AI_IDS = { openai: "openai", anthropic: "anthropic", gemini: "gemini", grok: "xai", groq: "groq", openrouter: "openrouter", mistral: "mistral", bedrock: "amazon", elevenlabs: "elevenlabs", cloudflare: "workers-ai" };
// Cloudflare Workers AI: env.AI.run("@cf/...").
const WORKERS_AI_CALL = /(?<![\w$])env\s*\??\.\s*AI\s*\.\s*run\s*\(/g;

const ANY_URL = new RegExp(PROVIDERS.map(([, , , re]) => re.source).join("|"));
/** A quick look at the raw text: could this file make a paid call, or hold a client or an address another file uses? */
export const mayPay = (text) => ANY_URL.test(text) || /@ai-sdk\/|["'](?:npm:|https:\/\/esm\.sh\/)?ai(?:@[^"']*)?["']|\bnew\s+(?:OpenAI|AzureOpenAI|Anthropic|GoogleGen|Groq|Mistral|Together|Replicate|Cohere|OpenRouter)|\btwilio\b|["'](?:npm:)?@tanstack\/ai["']|\benv\s*\??\.\s*AI\b/i.test(text);

const HTTP = /^(?:(?:globalThis|window|self|undici|axios|http|https|superagent|needle|ky|got|\$http)\.)?(?:\$?fetch|\$fetch|ofetch|axios|ky|got|needle|request|get|post|put|patch|stream)$/;
const isHttp = (callee) => {
  if (!callee) return false;
  if (/^(?:\$?fetch|\$fetch|ofetch|axios|ky|got|needle|request)$/.test(callee)) return true;
  return callee.includes(".") && HTTP.test(callee);
};
// A project's own request helper: fetchWithRetry(url), this.request(url), callApi(url).
const HTTPISH = /fetch|request|http|axios|invoke|callapi|apicall|postjson|proxy/i;
const NOT_A_CALL = /(?:^|\.)(?:log|warn|error|info|debug|includes|startsWith|endsWith|indexOf|test|match|replace|split|push|add|has|set|setHeader|header|append|connect|describe|it|expect|toBe|toEqual|contentSecurityPolicy|helmet)$|Error$/;
const FACTORY = /(?:^|\.)(?:create|extend|defaults)$/;

/** Every use of a name as a value, as positions. */
function usesOf(s, name) {
  const out = [];
  for (const m of s.bare.matchAll(new RegExp(String.raw`(?<![\w$])${esc(name)}(?![\w$])`, "g"))) { out.push(m.index); if (out.length > 200) break; }
  return out;
}

/** What the value at position i is used for: { call: open } | { name } | { base: true } | {}. */
function useAt(s, i) {
  let anchor = i;
  for (const o of s.around(i)) {
    if (s.bare[o] === "(") {
      const callee = s.callee(o);
      const isNew = s.wordEndingAt(s.prev(s.calleeAt - 1)) === "new";
      if (!callee || (isNew && /^(?:URL|Request)$/.test(callee)) || /^(?:String|encodeURI)$/.test(callee)) {
        const w = s.wordEndingAt(s.prev(o - 1));
        if (w) { if (["if", "while", "for", "switch", "catch"].includes(w)) return {}; }
        anchor = callee ? s.calleeAt : o;
        continue;
      }
      if (isNew || /^create[A-Z]/.test(callee)) return { base: true };
      if (FACTORY.test(callee)) { anchor = s.calleeAt; continue; }
      if (isHttp(callee)) return { call: o };
      if (NOT_A_CALL.test(callee)) return {};
      // Parameters of a function: a default value.
      if (s.functions.some((f) => f.paramsOpen === o)) return {};
      if (HTTPISH.test(callee)) return { call: o };
      const f = s.functions.find((x) => x.name === callee.split(".").pop());
      if (f && /\bfetch\s*\(|\baxios\b/.test(s.bare.slice(f.start, f.end))) return { call: o };
      return {};
    }
    if (s.bare[o] === "{" && s.blockKind(o) !== "") break;
    // A plain block, or a class body: where the statement is.
    if (s.bare[o] === "{") {
      const p = s.prev(o - 1);
      if (/[=(,:[?&|]/.test(s.bare[p]) || s.wordEndingAt(p) === "return" || (s.bare[p] === ">" && s.bare[p - 1] === "=")) { anchor = o; continue; }
      break;
    }
    anchor = o;
  }
  // The statement this is in: const X = ..., this.x = ..., a class field, or return.
  const before = s.bare.slice(Math.max(0, anchor - 2000), anchor);
  // One statement over several lines (const url = useA\n ? "..."\n : "...") is read as one line, and a comparison in it
  // (p === "a" ? ... : ...) isn't the "=" that sets the name.
  const stmt = before.slice(Math.max(before.lastIndexOf(";"), before.lastIndexOf("{"), before.lastIndexOf("}")) + 1)
    .replace(/[=!]==?/g, (x) => "#".repeat(x.length)).replace(/\s*\n\s*(?=\?(?!\?=)|:|\|\||&&|\+)/g, " ").replace(/(\?|:|\|\||&&|\+)[ \t]*\n\s*/g, "$1 ");
  if (/(?<![\w$.])return\b[^\n]*$/.test(stmt)) { const f = s.fnAt(anchor); return f?.name ? { name: f.name, fn: true } : {}; }
  const m = /([\w$]+)\s*[?!]?\s*(?::[^=\n]{0,150})?(?:\|\||\?\?)?=(?![=>])[^=\n]*$/.exec(stmt.slice(-600)) ?? /([\w$]+)\s*(?::[^=\n]{0,150})?=(?![=>])\s*$/.exec(stmt.slice(-600));
  return m ? { name: m[1] } : {};
}

// The text of the string or template around position i, from the host on, with ${...} as *.
function urlFrom(s, i) {
  const end = /["'`\s]/.exec(s.code.slice(i, i + 400));
  return s.code.slice(i, i + (end ? end.index : 400)).replace(/\$\{[^}]*\}?/g, "*");
}

/**
 * Follow a provider address to the requests that use it. Returns { calls: [{ open, url }], base, left } where base means
 * an SDK client is given the address, and left holds the exported names it was put in.
 */
function follow(s, at, url, seen = new Set(), depth = 0) {
  const out = { calls: [], base: false, names: [] };
  const u = useAt(s, at);
  if (u.call !== undefined) { out.calls.push({ open: u.call, url }); return out; }
  if (u.base) { out.base = true; return out; }
  if (!u.name || seen.has(u.name) || depth > 4) return out;
  seen.add(u.name);
  out.names.push({ name: u.name, url });
  merge(out, followName(s, u.name, url, seen, depth, at));
  return out;
}
function merge(a, b) { a.calls.push(...b.calls); a.base ||= b.base; a.names.push(...b.names); }

function followName(s, name, url, seen, depth, from) {
  const out = { calls: [], base: false, names: [] };
  const own = from === undefined ? null : s.declOf(name, from);
  for (const p of usesOf(s, name)) {
    // Another variable or a property that only shares the name.
    if (own && (s.bare[s.prev(p - 1)] === "." || s.declOf(name, p) !== own)) continue;
    // The place it was set, not a use.
    const after = s.next(p + name.length);
    if (s.bare[after] === "=" && s.bare[after + 1] !== "=" && s.bare[after + 1] !== ">") continue;
    // api.post("/chat") on a client made with this address.
    let next = after, method = "";
    if (s.bare[next] === ".") { method = s.wordEndingAt(next + 1 + /^[\w$]*/.exec(s.bare.slice(next + 1, next + 60))[0].length - 1); next = s.next(next + 1 + method.length); }
    if (s.bare[next] === "(" && s.match[next] > 0 && /^(?:get|post|put|patch|request|)$/.test(method)) {
      const arg = /^\s*["'`]([^"'`]*)/.exec(s.code.slice(next + 1, next + 300))?.[1];
      const decl = s.declOf(name, p);
      const isClient = decl?.init && FACTORY.test(s.callee(s.next(s.bare.indexOf("(", decl.init[0]))) || "");
      if (isClient) { out.calls.push({ open: next, url: arg === undefined ? "" : url.replace(/\/+$/, "") + (arg.startsWith("/") ? arg : `/${arg}`) }); continue; }
    }
    // ${BASE}/models: the rest of the template is the rest of the address. BASE + "/x" isn't read, so it counts as billed.
    let here = url;
    const gap = /^\s*\}/.exec(s.code.slice(p + name.length, p + name.length + 20));
    const end = gap ? p + name.length + gap[0].length : -1;
    if (end > 0 && /\$\{\s*(?:this\.)?$/.test(s.code.slice(Math.max(0, p - 12), p))) here = url.replace(/\/+$/, "") + urlFrom(s, end);
    else if (s.bare[after] === "+" || s.bare[after] === "." || s.bare[after] === "[") here = "";
    merge(out, follow(s, p, here, seen, depth + 1));
  }
  return out;
}

const hasHttp = (bare) => /\bfetch\s*\(|\baxios\b|\bky\b|\bgot\s*[(.]|\bundici\b|\$fetch\s*\(|\bhttps?\.request\s*\(/.test(bare);

/** Provider addresses kept in a name other files can import: name -> [{ provider, url }]. */
export function sharedUrls(s) {
  if (s._shared) return s._shared;
  const out = (s._shared = new Map());
  if (!ANY_URL.test(s.code)) return out;
  for (const [id, , , re] of PROVIDERS) for (const m of s.code.matchAll(new RegExp(re.source, "g"))) {
    if (s.fnAt(m.index)) continue;
    const u = useAt(s, m.index);
    if (u.name && !u.fn) { if (!out.has(u.name)) out.set(u.name, []); out.get(u.name).push({ provider: id, url: urlFrom(s, m.index) }); }
  }
  return out;
}

/** The provider an SDK client is made for: the address it is given, or the constructor's own. */
function clientsIn(s) {
  if (s._clients) return s._clients;
  const out = [];
  for (const [id, re] of SDK_CLIENTS) for (const m of s.bare.matchAll(new RegExp(re.source, "g"))) {
    const open = s.bare.indexOf("(", m.index);
    out.push({ id: atAddress(s, open) ?? id, sdk: id, index: m.index, open });
  }
  return (s._clients = out.sort((a, b) => a.index - b.index));
}
function atAddress(s, open) {
  const close = s.match[open];
  if (close < 0) return null;
  let text = s.code.slice(open, close);
  const v = /\bbaseURL\s*:\s*([\w$]+)/.exec(text) ?? (/\bbaseURL\s*[,}]/.test(text) ? [0, "baseURL"] : null);
  const d = v && s.declOf(v[1], open);
  if (d?.init) text += s.code.slice(...d.init);
  return PROVIDERS.find(([, , , re]) => re.test(text))?.[0] ?? null;
}

// The name a method is called on: openai in openai.chat.completions.create(, or model in model.generateContent(.
function receiver(s, dot) {
  let i = s.prev(dot - 1);
  for (let k = 0; k < 8; k++) {
    if (s.bare[i] === ")" && s.match[i] >= 0) { i = s.prev(s.match[i] - 1); continue; }
    if (s.bare[i] === "?" || s.bare[i] === "!") { i = s.prev(i - 1); continue; }
    const w = s.wordEndingAt(i);
    if (!w) return null;
    const p = s.prev(i - w.length);
    if (s.bare[p] === "." && (s.wordEndingAt(s.prev(p - 1)) || s.bare[s.prev(p - 1)] === ")")) {
      if (s.wordEndingAt(s.prev(p - 1)) === "this") return w;
      i = s.prev(p - 1);
      continue;
    }
    return w;
  }
  return null;
}

/** The client made or imported behind a name: { id, open?, file } or null. */
function clientBehind(project, file, name, at, depth = 0, seen = new Set()) {
  const s = project.s(file);
  const key = `${file}\n${name}\n${s.declOf(name, at)?.start ?? ""}`;
  if (seen.has(key) || seen.size > 400) return null;
  seen.add(key);
  const clients = clientsIn(s);
  const f = s.functions.find((x) => x.name === name);
  if (f) { const c = clients.find((x) => f.start <= x.index && x.index < f.end); if (c) return { ...c, file }; }
  const ds = [s.declOf(name, at)?.init, ...s.assignments(name)].filter(Boolean);
  for (const [a, b] of ds) {
    const c = clients.find((x) => a <= x.index && x.index < b);
    if (c) return { ...c, file };
  }
  if (depth > 3) return null;
  for (const [a, b] of ds) for (const m of s.bare.slice(a, Math.min(b, a + 300)).matchAll(/(?<![\w$.])[A-Za-z_$][\w$]*/g)) {
    if (m[0] === name || m[0] === "await" || m[0] === "new") continue;
    const c = clientBehind(project, file, m[0], a, depth + 1, seen);
    if (c) return c;
  }
  const imp = project.imports(file).get(name);
  if (imp?.target && mayPay(project.files.get(imp.target))) {
    const t = project.s(imp.target);
    if (imp.imported !== "default" && imp.imported !== "*") return clientBehind(project, imp.target, imp.imported, t.bare.length, depth + 1, seen);
    const d = /\bexport\s+default\s+([\w$]+)|\bmodule\.exports\s*=\s*([\w$]+)/.exec(t.bare);
    if (d && d[1] !== "new") return clientBehind(project, imp.target, d[1] ?? d[2], t.bare.length, depth + 1, seen);
    const c = clientsIn(t)[0];
    if (c) return { ...c, file: imp.target };
  }
  return null;
}

/** The provider behind the model an AI SDK call is given. */
function aiSdkProvider(project, file, open) {
  const s = project.s(file);
  const imports = project.imports(file);
  const ofPackage = (spec) => { const m = AI_SDK_PACKAGE.exec(spec); return m ? AI_SDK_IDS[m[1]] ?? null : /@openrouter\/ai-sdk-provider/.test(spec) ? "openrouter" : null; };
  const byName = (name, at, depth) => {
    const d = s.declOf(name, at)?.init;
    if (d) {
      const text = s.code.slice(...d);
      const url = PROVIDERS.find(([, , , re]) => re.test(text))?.[0];
      if (url) return url;
      const o = s.bare.indexOf("(", d[0]);
      return (o > 0 && o < d[1] && atAddress(s, o)) || (depth < 4 ? inText(d, depth + 1) : null);
    }
    const imp = imports.get(name);
    if (imp) {
      const p = ofPackage(imp.spec);
      if (p) return p;
      if (imp.target && depth < 4) {
        const t = project.s(imp.target);
        for (const [, v] of project.imports(imp.target)) { const q = ofPackage(v.spec); if (q) return PROVIDERS.find(([, , , re]) => re.test(t.code))?.[0] ?? q; }
      }
    }
    return null;
  };
  const inText = ([a, b], depth) => {
    for (const m of s.bare.slice(a, Math.min(b, a + 600)).matchAll(/(?<![\w$.])[A-Za-z_$][\w$]*/g)) { const p = byName(m[0], a, depth); if (p) return p; }
    // A plain "openai/gpt-4o" goes through Vercel's gateway.
    return /^\s*["'`][\w.-]+\/[\w.:-]+["'`]/.test(s.code.slice(a, b)) ? "vercel-gateway" : null;
  };
  const close = s.match[open];
  if (close > 0) {
    const text = s.bare.slice(open, close);
    const m = /(?<![\w$.])model\s*:/.exec(text);
    if (m) { const a = s.next(open + m.index + m[0].length); const p = inText([a, s.exprEnd(a)], 0); if (p) return p; }
    else if (/(?<![\w$.])model\s*[,}\n]/.test(text)) { const p = byName("model", open, 0); if (p) return p; }
  }
  const all = [...new Set([...imports.values()].map((v) => ofPackage(v.spec)).filter(Boolean))];
  return all.length === 1 ? all[0] : "ai";
}

/** The provider behind the adapter a TanStack AI call is given. */
function adapterOf(project, file, open) {
  const s = project.s(file), imports = project.imports(file);
  const idOf = (name) => { const v = imports.get(name), m = v && TANSTACK_AI_PACKAGE.exec(v.spec); return m ? TANSTACK_AI_IDS[m[1]] ?? null : null; };
  const inText = (a, b, depth) => {
    for (const m of s.bare.slice(a, Math.min(b, a + 600)).matchAll(/(?<![\w$.])[A-Za-z_$][\w$]*/g)) {
      const d = idOf(m[0]) ? null : s.declOf(m[0], a)?.init;
      const id = idOf(m[0]) ?? (d && depth < 3 && d[0] !== a ? inText(...d, depth + 1) : null);
      if (id) return id;
    }
    return null;
  };
  const m = /(?<![\w$.])adapter\s*(:)?/.exec(s.bare.slice(open, s.match[open] > 0 ? s.match[open] : open + 2000));
  const at = m ? open + m.index + (m[1] ? m[0].length : 0) : -1;
  const id = at < 0 ? null : inText(at, m[1] ? s.exprEnd(at) : at + "adapter".length, 0);
  const all = [...new Set([...imports.keys()].map(idOf).filter(Boolean))];
  return id ?? (all.length === 1 ? all[0] : "ai");
}

/** Paid calls in one file: [{ provider, index, open, how, billed, tied, client }], in order. */
export function paidCalls(project, file) {
  const s = project.s(file);
  if (s._paid) return s._paid;
  const calls = [];
  const seen = new Set();
  const add = (c) => { const k = `${c.provider}:${c.index}`; if (!seen.has(k)) { seen.add(k); calls.push({ tied: true, billed: true, ...c }); } };
  const { code, bare } = s;
  // A provider URL counts only in a file that makes HTTP requests.
  if (hasHttp(bare)) {
    const handle = (id, r, at, url) => {
      for (const c of r.calls) { s.callee(c.open); add({ provider: id, index: s.calleeAt, open: c.open, how: "fetch", billed: billed(id, c.url) }); }
      if (r.calls.length || r.base || at === undefined) return;
      // Kept in a name another file sends the request with: found again when that file is read.
      for (const { name, url: u } of r.names) {
        const out = project.exportedAs(file, name);
        if (out.length) for (const g of project.importers(file)) for (const [local, imported] of project.namesFrom(g, file)) {
          if (!out.includes(imported)) continue;
          const there = followName(project.s(g), local, u, new Set([local]), 0);
          if (there.calls.length || there.base) return;
        }
      }
      add({ provider: id, index: at, open: -1, how: "fetch", tied: false, billed: billed(id, url) });
    };
    for (const [id, , , re] of PROVIDERS) {
      if (!re.test(code)) continue;
      for (const m of code.matchAll(new RegExp(re.source, "g"))) {
        if (/^\s*(?:import|export\s+type|type)\b/.test(code.slice(Math.max(code.lastIndexOf("\n", m.index), bare.lastIndexOf(";", m.index)) + 1, m.index))) continue;
        const url = urlFrom(s, m.index);
        handle(id, follow(s, m.index, url), m.index, url);
      }
    }
    for (const [local, v] of project.imports(file)) {
      if (!v.target || !ANY_URL.test(project.files.get(v.target))) continue;
      for (const { provider, url } of sharedUrls(project.s(v.target)).get(v.imported) ?? []) handle(provider, followName(s, local, url, new Set([local]), 0));
    }
  }
  const own = clientsIn(s);
  const lent = [...project.imports(file).values()].some((v) => v.target && mayPay(project.files.get(v.target)));
  if (own.length || lent) for (const m of bare.matchAll(SDK_CALL)) {
    const only = ONLY_ON.find(([re]) => re.test(m[0]))?.[1];
    if (only && !lent && !own.some((x) => only.includes(x.sdk))) continue;
    const name = receiver(s, m.index);
    let c = name && clientBehind(project, file, name, m.index);
    // A client whose name can't be followed: the nearest one made above, as long as the method is a telling one.
    if (!c && own.length) c = { ...(own.findLast((x) => x.index < m.index) ?? own[0]), file, guess: true };
    if (!c || (only && !only.includes(c.sdk))) continue;
    add({ provider: c.id, index: m.index, open: m.index + m[0].length - 1, how: "sdk", client: c, receiver: name });
  }
  if (AI_SDK_IMPORT.test(code)) for (const m of bare.matchAll(AI_SDK_CALL)) {
    const open = m.index + m[0].length - 1;
    if (s.wordEndingAt(s.prev(m.index - 1)) === "function") continue;
    add({ provider: aiSdkProvider(project, file, open), index: m.index, open, how: "ai-sdk" });
  }
  for (const [local, v] of project.imports(file)) {
    if (!TANSTACK_AI.test(v.spec) || !TANSTACK_AI_CALL.test(v.imported)) continue;
    for (const m of bare.matchAll(new RegExp(String.raw`(?<![\w$.])${esc(local)}\s*\(`, "g"))) {
      const open = m.index + m[0].length - 1;
      if (s.wordEndingAt(s.prev(m.index - 1)) !== "function") add({ provider: adapterOf(project, file, open), index: m.index, open, how: "ai-sdk" });
    }
  }
  for (const m of bare.matchAll(WORKERS_AI_CALL)) add({ provider: "workers-ai", index: m.index, open: m.index + m[0].length - 1, how: "binding" });
  return (s._paid = calls.sort((a, b) => a.index - b.index));
}
