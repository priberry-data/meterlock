// What the caller controls in a paid call: the model, the output length, the prompt, or the key it is billed to.
import { TAN_FN } from "./frameworks.mjs";
import { esc } from "./project.mjs";
import { envNames, stoppers } from "./guards.mjs";

const TOKEN_FIELD = /\b(max_tokens|maxTokens|max_completion_tokens|maxCompletionTokens|max_output_tokens|maxOutputTokens|max_new_tokens)\s*:\s*([^,}\n]+)/g;
const TOKEN_SHORT = /[{,]\s*(max_tokens|maxTokens|maxOutputTokens)\s*(?=[,}])/g;
const PROMPT_FIELD = /(?<![\w$.])(messages|prompt|input|contents|content|text|parts)\s*(?:(?=:\s*([^\n]{1,400}))|(?=\s*[,}\n]))/g;
const FIXED_SYSTEM = /(?<![\w$.])(?:role\s*:\s*["'`](?:system|developer)["'`]\s*,\s*content\s*:|system\s*:|systemInstruction\s*:|instructions\s*:|systemPrompts?\s*:)\s*([^\n]{1,400})/g;

// Methods that hand back the caller's own words.
const SAME = String.raw`(?:\s*\??\.\s*(?:trim|slice|substring|toString|toLowerCase|toUpperCase|at)\s*\([^()]{0,60}\)|\s*\??\.\s*[\w$]+(?!\s*\()|\s*\[[^\]]{0,60}\])*`;
const WHOLE = new RegExp(String.raw`^\s*\(?\s*(?:String\s*\(\s*)?([A-Za-z_$][\w$]*)(${SAME})\s*\)?\s*(?:(?:\|\||\?\?)\s*(?:["'\`][^"'\`]*["'\`]|\[\s*\]|undefined|null)\s*)?(?:as\s+[\w$.<>[\]|\s]+)?$`);

/** Is X.json() the caller's request, or an answer from somewhere else (const res = await fetch(...))? */
function isReply(s, name, at) {
  const d = s.declOf(name, at);
  if (!d?.init) return false;
  const text = s.bare.slice(d.init[0], Math.min(d.init[1], d.init[0] + 400));
  if (/^(?:await\s+)?(?:req|request|ctx|c|event)\b/.test(text)) return false;
  return /\bawait\b|\bfetch\s*\(|\)\s*$/.test(text);
}

/** Names holding values from the request in the code around position `at`. */
export function requestNames(s, at, kind, f) {
  const names = new Set();
  let top = f ?? s.fnAt(at);
  while (top?.parent) top = top.parent;
  const inScope = (i) => !top || (top.start <= i && i < top.end) || !s.fnAt(i);
  const SRC = /^\(?\s*(?:await\s+)?(?:\(\s*await\s+)?(?:([\w$]+)((?:\s*\.\s*[\w$]+)*)(?:\s*\.\s*clone\s*\(\s*\))?\s*\.\s*(?:json|formData|text)\s*\(\s*\)|(?:req|request|ctx\.request|event)\s*\.\s*(?:body|query|params)\b|read(?:Validated)?Body\s*(?:<[^>]*>)?\s*\(|readFormData\s*\(|get(?:Validated)?Query\s*\(|JSON\.parse\s*\(\s*(?:await\s+)?([\w$]+)[\w$.]*(?:\s*\.\s*text\s*\(\s*\)|\.body\b)?\s*(?:\|\|[^)]*|\?\?[^)]*)?\))/;
  const GET = /^(?:String\s*\(\s*)?[\w$.\s]*(?:searchParams|formData|\bdata|\bform)\s*\.\s*get\s*\(/;
  const list = s.decls.filter((d) => d.init && inScope(d.start));
  for (const d of list) {
    const text = s.bare.slice(d.init[0], Math.min(d.init[1], d.init[0] + 400));
    const m = SRC.exec(text);
    if (m) {
      const from = m[1] ?? m[3];
      if (from && !m[2] && isReply(s, from, d.start)) continue;
      if (m[3] && !/^(?:req|request|event|c|ctx)$/.test(m[3]) && !names.has(m[3]) && !/\.(?:text|body)/.test(m[0])) continue;
      for (const n of d.names) names.add(n);
    } else if (GET.test(text)) for (const n of d.names) names.add(n);
  }
  if (kind === "Server action" && f) for (const p of s.params(f)) for (const n of paramNames(p)) names.add(n);
  // createServerFn().handler(({ data }) => ...): data is what the caller sent, context isn't.
  if (kind === TAN_FN && f) {
    const p = s.params(f)[0] ?? "";
    const m = /^\{(?:[\s\S]*,)?\s*data\s*(?::\s*(\{[^}]*\}|[\w$]+))?/.exec(p);
    if (m) for (const n of m[1] ? paramNames(m[1]) : ["data"]) names.add(n);
    else if (/^[\w$]+/.test(p)) for (const n of paramNames(p)) names.add(n);
  }
  // NestJS: @Body() dto.
  if (f) for (const p of s.params(f)) if (/@(?:Body|Query|Param)\s*\(/.test(p)) for (const n of paramNames(p.replace(/@\w+\s*\([^)]*\)/g, ""))) names.add(n);
  return spread(s, names, list);
}

/** const { messages } = body; const text = body.text.trim(). */
function spread(s, names, list) {
  for (let pass = 0; pass < 3; pass++) for (const d of list) {
    if (d.names.every((n) => names.has(n))) continue;
    const m = WHOLE.exec(s.code.slice(d.init[0], Math.min(d.init[1], d.init[0] + 300)));
    if (m && names.has(m[1])) for (const n of d.names) names.add(n);
  }
  return names;
}

export function paramNames(p) {
  const t = p.replace(/^\s*(?:(?:private|public|protected|readonly)\s+)*/, "");
  if (t[0] === "{" || t[0] === "[") {
    const close = t.indexOf(t[0] === "{" ? "}" : "]");
    return [...t.slice(1, close < 0 ? undefined : close).matchAll(/(?:^|,)\s*(?:\.\.\.)?([\w$]+)(?:\s*:\s*([\w$]+))?/g)].map((m) => m[2] ?? m[1]);
  }
  const m = /^(?:\.\.\.)?([\w$]+)/.exec(t);
  return m ? [m[1]] : [];
}

const DIRECT = /\b(?:req|request)\s*\.\s*(?:body|query|params)\b|\b(?:req|request)\s*\.\s*json\s*\(\s*\)|\bsearchParams\s*\.\s*get\s*\(/;
export function isTainted(expr, names) {
  if (DIRECT.test(expr)) return true;
  for (const m of expr.matchAll(/(?<![.\w$])([\w$]+)/g)) if (names.has(m[1])) return true;
  return false;
}

/** Carry the caller's values from a call to the parameters of the function it calls. */
export function passOn(s, open, names, t, f) {
  const out = new Set();
  if (!(open >= 0)) return { names: out, any: false };
  const args = s.args(open).map(([a, b]) => s.code.slice(a, b));
  const params = t.params(f);
  let any = false;
  args.forEach((arg, i) => {
    if (!isTainted(arg, names)) return;
    any = true;
    const p = params[i] ?? (params.at(-1)?.startsWith("...") ? params.at(-1) : null);
    if (!p) return;
    if (/^\s*\{/.test(p) && /^\s*\{/.test(arg)) {
      // ask({ prompt, model: "x" }) into ({ prompt, model }): field by field.
      const whole = /\.\.\./.test(arg);
      for (const m of p.slice(p.indexOf("{") + 1).split("}")[0].matchAll(/(?:^|,)\s*(?:\.\.\.)?([\w$]+)(?:\s*:\s*([\w$]+))?/g)) {
        const v = new RegExp(String.raw`(?<![\w$.])${esc(m[1])}\s*(?::\s*([^,}]+)|(?=[,}\s]))`).exec(arg);
        if (whole || (v && isTainted(v[1] ?? m[1], names))) out.add(m[2] ?? m[1]);
      }
      return;
    }
    // An object with some of the caller's values: which fields isn't followed, so the whole of it counts.
    for (const n of paramNames(p)) out.add(n);
  });
  return { names: out, any };
}

/** The text the call is made with: its arguments, and what the names in them were set to. */
export function payloadText(s, call, names) {
  if (call.open < 0) return "";
  const parts = [[call.open, s.match[call.open] < 0 ? Math.min(s.bare.length, call.open + 1500) : s.match[call.open] + 1]];
  const seen = new Set();
  const out = [];
  let size = 0;
  if (call.receiver) parts.push(...inits(s, call.receiver, call.index, seen, names));
  while (parts.length && size < 30_000 && out.length < 40) {
    const [a, b] = parts.shift();
    const text = s.code.slice(a, Math.min(b, a + 12_000));
    out.push(text);
    size += text.length;
    for (const m of s.bare.slice(a, Math.min(b, a + 12_000)).matchAll(/(?<![\w$.])(?:\.\.\.)?([A-Za-z_$][\w$]*)/g)) {
      const e = s.next(a + m.index + m[0].length);
      if (s.bare[e] === ":" && !/\?[^:]*$/.test(s.bare.slice(Math.max(a, a + m.index - 60), a + m.index))) continue; // a key
      if (seen.size < 60) parts.push(...inits(s, m[1], a, seen, names));
    }
  }
  return out.join("\n");
}
function inits(s, name, at, seen, names) {
  if (seen.has(name)) return [];
  seen.add(name);
  const d = s.declOf(name, at);
  if (!d?.init || d.pattern) return [];
  const out = [];
  // The request itself is the caller's words, not something the server wrote around them.
  if (!names.has(name)) out.push(d.init);
  // payload.model = x, messages.push({ ... })
  for (const m of s.bare.matchAll(new RegExp(String.raw`(?<![\w$.])${esc(name)}\s{0,10}(?:\.\s{0,10}([\w$]+)\s{0,10}=(?![=>])|\.\s{0,10}(?:push|unshift)\s{0,10}\()`, "g"))) {
    if (s.declOf(name, m.index) !== d) continue;
    const a = m.index + m[0].length;
    if (m[1]) out.push([s.bare.lastIndexOf(m[1], a), s.exprEnd(s.next(a))]);
    else if (s.match[a - 1] > 0) out.push([a - 1, s.match[a - 1] + 1]);
    if (out.length > 10) break;
  }
  return out;
}

// Does this value hold words the server wrote? "server", "caller" (only the caller's own), or null (can't tell).
function whose(expr, names) {
  const e = expr.trim().replace(/;$/, "");
  const q = e[0];
  if (q === "`") {
    const end = e.indexOf("`", 1);
    const body = e.slice(1, end < 0 ? undefined : end);
    const own = body.replace(/\$\{[^}]*\}?/g, "").replace(/[^\p{L}]/gu, "");
    if (own.length >= 12) return "server";
    return isTainted([...body.matchAll(/\$\{([^}]*)/g)].map((m) => m[1]).join(" "), names) ? "caller" : null;
  }
  if (q === '"' || q === "'") return e.replace(/[^\p{L}]/gu, "").length >= 3 ? "server" : null;
  const m = WHOLE.exec(e);
  if (m && (names.has(m[1]) || (/^(?:req|request)$/.test(m[1]) && DIRECT.test(e)))) return "caller";
  return null;
}

/** { tokenCap, freeTokens, model, passthrough, prompt } for one call, given the caller's names. */
export function readPayload(s, call, names, text) {
  let any = false, free = false;
  for (const m of text.matchAll(TOKEN_FIELD)) { any = true; if (isTainted(m[2], names)) free = true; }
  for (const m of text.matchAll(TOKEN_SHORT)) { any = true; if (names.has(m[1])) free = true; }
  const spreads = [...text.matchAll(/\.\.\.\s*\(?\s*([\w$.]+)/g)].some((m) => isTainted(m[1], names));
  const allowList = /\.(?:includes|has)\s*\(\s*(?:[\w$]+\.)*model\b|\bALLOWED_MODELS\b|\b[A-Z_]*MODELS\s*\.\s*(?:some|includes|has|find)\s*\(|\bz\.enum\s*\(/.test(s.code);
  let model = false;
  for (const m of text.matchAll(/(?<![\w$.])model\s*:\s*([^,}\n]+)/g)) if (isTainted(m[1], names)) model = true;
  if (/(?<![\w$.])model\s*[,}\n]/.test(text) && names.has("model")) model = true;
  const inUrl = /models\/\$\{\s*([\w$.]+)/.exec(text);
  if (inUrl && isTainted(inUrl[1], names)) model = true;
  if (allowList) model = false;
  const body = /(?<![\w$.])body\s*:\s*JSON\.stringify\s*\(\s*([\w$.]+)\s*\)/.exec(text);
  const passthrough = spreads || /(?<![\w$.])body\s*:\s*(?:await\s+[\w$.]+\.text\s*\(\s*\)|(?:req|request)\.body\b)/.test(text) || (!!body && isTainted(body[1], names)) || (/(?<![\w$.])body\s*[,}]/.test(text) && names.has("body"));

  // Who writes the prompt.
  let caller = false, server = false;
  for (const m of text.matchAll(PROMPT_FIELD)) {
    if (m[2] === undefined) { if (names.has(m[1])) caller = true; continue; }
    // The value runs to the next field.
    const v = fieldValue(m[2]);
    const w = whose(/^\[\s*[\w$.]+\s*\]$/.test(v) ? v.slice(1, -1) : v, names);
    if (w === "caller") caller = true;
    else if (w === "server" && !/^["'`](?:text|user|image_url|input_text)["'`]$/.test(v)) server = true;
  }
  if (call.how === "sdk" && call.client?.sdk === "gemini" && call.open >= 0) {
    const a0 = s.args(call.open)[0];
    const w = a0 && whose(s.code.slice(...a0), names);
    if (w === "caller") caller = true;
  }
  // const prompt = `You are ... ${question}` handed over by name: its text is part of `text`, and is the server's.
  for (const m of text.matchAll(/`((?:[^`\\]|\\.){12,8000})`/g)) if (/\s/.test(m[1].trim()) && !/^https?:/.test(m[1]) && !/^(?:Bearer|Basic|Key|Token)\s/.test(m[1]) && m[1].replace(/\$\{[^}]*\}?/g, "").replace(/[^\p{L}]/gu, "").length >= 12) server = true;
  for (const m of text.matchAll(FIXED_SYSTEM)) if (whose(fieldValue(m[1]), names) !== "caller") server = true;
  return { tokenCap: any && !free && !(spreads && any) ? "yes" : "no", freeTokens: free, model, passthrough, prompt: caller && !server };
}
function fieldValue(text) {
  let depth = 0, q = null;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) { if (c === "\\") i++; else if (c === q) q = null; continue; }
    if (c === '"' || c === "'" || c === "`") q = c;
    else if (c === "(" || c === "[" || c === "{") depth++;
    else if (c === ")" || c === "]" || c === "}") { if (--depth < 0) return text.slice(0, i); } else if (c === "," && !depth) return text.slice(0, i);
  }
  return text;
}

// ---------- Whose key pays

const KEY_IN_REQUEST = [
  /["'`]?(?:authorization)["'`]?\s*:\s*`(?:Bearer|Token|Key|Basic)?\s*\$\{([^}]*)\}\s*`/gi,
  /["'`]?(?:authorization)["'`]?\s*:\s*["'](?:Bearer|Token|Key|Basic) ["']\s*\+\s*([^,}\n]+)/gi,
  /["'`]?(?:x-api-key|xi-api-key|api-key|x-goog-api-key)["'`]?\s*:\s*([^,}\n]+)/gi,
  /[?&]key=\$\{([^}]*)\}/gi,
  /["'`]?(?:authorization)["'`]?\s*:\s*([\w$.]+)\s*[,}\n]/gi,
];

// A schema or a validator that can supply a key of its own.
const FILLS_IN = /\.\s*(?:default|prefault|catch|transform|overwrite|pipe|extend|merge|and)\s*\(|\bpreprocess\b|\benv\b|\.\.\.|\|\||\?\?/;
/** Does this value come only from the caller? path: the hops, so a parameter can be followed back to what was passed. */
function fromCaller(project, path, k, expr, at, depth = 0) {
  const hop = path[k];
  const s = project.s(hop.file);
  // encodeURIComponent(key) is still the key, and key || "" is the caller's key or none at all.
  expr = expr.replace(/\bencodeURIComponent\s*\(\s*([\w$.?]+(?:\.trim\s*\(\s*\))?)\s*\)/g, "$1").replace(/(?:\|\||\?\?)\s*(?:""|''|``|null(?![\w$])|undefined(?![\w$]))\s*;?\s*$/, "");
  // Body.safeParse(json) is still what the caller sent, when the schema is in this file and can't put a value in itself.
  expr = expr.replace(/^\s*(?:await\s+)?([\w$]+)\s*\.\s*(?:safeParse|parse)(?:Async)?\s*\(\s*([\w$.]+)\s*\)\s*;?\s*$/, (all, schema, value) => { const d = s.declOf(schema, at); return d?.init && !FILLS_IN.test(s.code.slice(...d.init)) ? value : all; });
  if (depth > 8 || envNames(expr).length || /\bimport\.meta\b|\bprocess\b|\bDeno\b/.test(expr)) return false;
  if (/^\s*(?:await\s+)?(?:req|request|c\.req|ctx\.request)\s*\.\s*(?:headers\b|header\s*\(|body\b|query\b)/.test(expr)) return !/\|\||\?\?|\?[^.]/.test(expr);
  if (/["'`]/.test(expr.replace(/\.(?:replace|split|get|trim|header)\s*\([^)]*\)/g, ""))) return false;
  const roots = [...expr.replace(/\.(?:replace|split|get|trim|header)\s*\([^)]*\)/g, "").matchAll(/(?<![\w$.])([A-Za-z_$][\w$]*)/g)].map((m) => m[1]).filter((n) => !/^(?:as|string|String|await)$/.test(n));
  if (!roots.length) return false;
  return roots.every((n) => {
    if (s.assignments(n).length >= 20) return false; // only the first 20 are kept: a later one may be the server's key
    if (hop.names.sure.has(n) || hop.names.via.has(n)) {
      const d = s.declOf(n, at);
      if (d?.defaults.has(n)) return false; // { apiKey = OUR_KEY } = body
      for (const [a, b] of s.assignments(n)) if (!fromCaller(project, path, k, s.code.slice(a, b), a, depth + 1)) return false;
      if (d?.init) return !envNames(s.code.slice(...d.init)).length && (!/\|\||\?\?/.test(s.bare.slice(...d.init)) || eitherIsCallers(project, path, k, s, d, depth));
      return k === 0 || passed(project, path, k, n, depth);
    }
    const d = s.declOf(n, at);
    if (d?.init) return !d.defaults.has(n) && !s.assignments(n).some(([a, b]) => !fromCaller(project, path, k, s.code.slice(a, b), a, depth + 1)) && fromCaller(project, path, k, s.code.slice(...d.init), d.start, depth + 1);
    return k > 0 && passed(project, path, k, n, depth);
  });
}
// const key = apiKey || geminiKey || "": every side is a plain name that comes from the caller.
function eitherIsCallers(project, path, k, s, d, depth) {
  const text = s.code.slice(...d.init).trim().replace(/;$/, "").replace(/(?:\|\||\?\?)\s*(?:""|''|``|null|undefined)$/, "");
  const parts = text.split(/\|\||\?\?/).map((x) => x.trim());
  return parts.every((x) => /^[\w$]+(?:\??\.[\w$]+)*$/.test(x) && fromCaller(project, path, k, x, d.start, depth + 1));
}
// The parameter n of hop k: what the hop before passed for it.
function passed(project, path, k, n, depth) {
  const hop = path[k], prev = path[k - 1];
  if (!hop.fn || !(prev?.callOpen >= 0)) return false;
  const s = project.s(hop.file), t = project.s(prev.file);
  const params = s.params(hop.fn);
  const i = params.findIndex((p) => paramNames(p).includes(n));
  if (i < 0 || new RegExp(String.raw`(?<![\w$])${esc(n)}\s*(?::[^=,]*)?=`).test(params[i])) return false;
  const arg = t.args(prev.callOpen)[i];
  if (!arg) return false;
  let text = t.code.slice(...arg);
  if (/^\s*\{/.test(text)) { const m = new RegExp(String.raw`(?<![\w$.])${esc(n)}\s*(?::\s*([^,}]+)|(?=\s*[,}]))`).exec(text); if (!m) return false; text = m[1] ?? n; }
  return fromCaller(project, path, k - 1, text, arg[0], depth + 1);
}

/** "yes": the caller's own key pays, always. "unsure": an SDK that uses the server's key when none is sent. "no". */
export function callersKey(project, path, call, text) {
  const k = path.length - 1;
  const s = project.s(path[k].file);
  const exprs = [];
  let sdk = false;
  if (call.how === "sdk") {
    const c = call.client;
    if (!c || c.guess || c.file !== path[k].file || !(s.fnAt(c.index)) || s.match[c.open] < 0) return "no";
    const a0 = s.args(c.open)[0];
    const arg = a0 ? s.code.slice(...a0) : "";
    const m = /(?<![\w$.])(?:apiKey|auth)\s*(?::\s*([^,}\n]+)|(?=\s*[,}]))/.exec(arg);
    if (m) exprs.push(m[1] ?? m[0].trim());
    else if (/^[\w$.]+$/.test(arg.trim())) exprs.push(arg);
    else return "no";
    sdk = true;
  } else if (call.how === "fetch") {
    for (const re of KEY_IN_REQUEST) for (const m of text.matchAll(re)) exprs.push(m[1]);
  } else {
    const m = /\bcreate[A-Z]\w*\s*\(\s*\{[^}]*?(?<![\w$.])apiKey\s*(?::\s*([^,}\n]+)|(?=\s*[,}]))/.exec(text);
    if (!m) return "no";
    exprs.push(m[1] ?? "apiKey");
    sdk = true;
  }
  if (!exprs.length || !exprs.every((e) => fromCaller(project, path, k, e, call.index))) return "no";
  // createServerFn().validator((d) => ({ ...d, key: d.key || OUR_KEY })): what the handler gets isn't what was sent.
  const first = path[0].fn && project.s(path[0].file);
  if (first && /\bcreateServerFn\b/.test(first.bare)) {
    const from = first.bare.lastIndexOf("createServerFn", path[0].fn.start);
    const chain = from < 0 ? "" : first.code.slice(from, path[0].fn.start);
    const named = /\.\s*(?:inputValidator|validator)\s*\(\s*([\w$]+)\s*\)/.exec(chain)?.[1];
    const d = named ? first.declOf(named, from) : null;
    if ((named && !d?.init) || /\benv\b|\|\||\?\?|\.\s*default\s*\(/.test(chain.replace(/\bif\s*\((?:[^()]|\([^()]*\))*\)/g, "")) || (d?.init && FILLS_IN.test(first.code.slice(...d.init)))) return "no";
  }
  if (!sdk) return "yes";
  // OpenAI's and others' clients fall back to the server's key when none is given, so an empty key has to be refused.
  const refused = path.some((h) => {
    const t = project.s(h.file);
    return stoppers(t, h.from, h.to).some((x) => x.always && /^!\s*(?:[\w$.?]*key[\w$]*)\s*(?:$|\|\|)|\|\|\s*!\s*[\w$.?]*key[\w$]*\s*(?:$|\|\|)/i.test(t.code.slice(...x.if.cond).trim()));
  });
  return refused ? "yes" : "unsure";
}
