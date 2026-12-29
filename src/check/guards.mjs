// Sign-in checks, limits and spending caps: what counts, and whether it really stops the request.
//
// "yes" needs a check this file can see, that always runs before the call, and that ends the request when it fails.
// Anything that only might be a check is "unsure". A check that never stops anything isn't one.
import { esc } from "./project.mjs";

// Sign-in checks from libraries Meterlock knows. A check counts only if a failed check stops the request.
const AUTH_KNOWN = /\.auth\.getUser\s*\(|\.auth\.getClaims\s*\(|\bgetServerSession\s*\(|\bserverSupabaseUser\s*\(|\bgetUserSession\s*\(|\bgetKindeServerSession\s*\(|\bawait\s+auth\s*\(\s*\)|\bcurrentUser\s*\(|\bgetAuth\s*\(|\.verifyIdToken\s*\(|\bjwtVerify\s*\(|\bjwt\.verify\s*\(|\bvalidateRequest\s*\(|\bvalidateSession(?:Token)?\s*\(|\bauth\.api\.getSession\s*\(|\.isAuthenticated\s*\(\s*\)|\bgetUser\s*\(\s*(?:token|jwt|accessToken)\b/g;
export const AUTH_THROWS = /\bauth\s*\(\s*\)\s*\.protect\s*\(|\bauth\.protect\s*\(|\bpassport\.authenticate\s*\(|\bwithApiAuthRequired\s*\(|\brequireUserSession\s*\(|\brequireAuth\s*\(\s*\)\s*(?:,|$)/;
export const AUTHISH = /auth|user|session|sign|login|logged|guard|protect|require|verify|token|jwt|clerk|member|account|permission|identity/i;

// A limit used in the handler, or a limiter made at the top of the file and used in the handler.
export const LIMIT_KNOWN = /\brateLimit\s*\(\s*\{|\benv\.[A-Z_]+\.limit\s*\(\s*\{|\brpc\s*\(\s*["'`][\w]*rate[_-]?limit|\.from\s*\(\s*["'`][\w]*rate[_-]?limit/i;
export const LIMIT_DEF = /@upstash\/ratelimit|\bnew\s+Ratelimit\b|rate-limiter-flexible|express-rate-limit|@arcjet\//;
const LIMIT_USE = /\.limit\s*\(|\.consume\s*\(|\.protect\s*\(/;
export const LIMIT_PACKAGE = /^(?:npm:)?(?:express-rate-limit|express-slow-down|@fastify\/rate-limit|fastify-rate-limit|hono-rate-limiter|rate-limiter-flexible|koa-ratelimit)/;
// Meterlock's own middleware: imported, and guard.begin() called in the handler.
export const METERLOCK = /["'](?:npm:)?meterlock(?:@[^"']*)?["']|\bcreateGuard\s*\(/;
// "rate" only as a word of its own in the name: generateText and moderate aren't limits.
export const LIMITISH = /(?<![A-Za-z])rate(?![a-z])|(?<![A-Za-z])RATE(?![A-Z])|Rate(?![a-z])|[Ll]imit|LIMIT|[Tt]hrottl|THROTTL|[Qq]uota|QUOTA|[Cc]ool_?[Dd]own|COOL_?DOWN/;

export const BUDGET_KNOWN = /\bif\s*\([^)]{0,300}\b(?:credits?|budget|quota|balance|spend(?:ing)?|usage|tokens_?used|daily_?limit|remaining|allowance)\w*\b[^)]{0,300}(?:<=?|>=?)[^)]{0,300}\)|\brpc\s*\(\s*["'`]\w*(?:credit|budget|quota|spend|usage)\w*["'`]|\.from\s*\(\s*["'`]\w*(?:credit|budget|quota|usage)\w*["'`]\s*\)[\s\S]{0,200}?\.(?:update|upsert)\s*\(/i;
export const BUDGETISH = /credit|budget|quota|spend|usage|balance|allowance/i;

const DENY = /(?<!\d)40[13](?!\d)|unauthori[sz]ed|unauthenticated|forbidden|not (?:signed|logged) in|(?:redirect|navigate)\s*\([^)]{0,80}(?:login|log-in|sign-?in|auth)/i;
const TOO_MANY = /(?<!\d)429(?!\d)|too many requests|rate.?limit|(?:limit|quota) (?:reached|exceeded)|(?:limit|quota)[_ ]?(?:reached|exceeded)|slow down/i;
const PAY_OR_DENY = /(?<!\d)40[23](?!\d)|payment required|upgrade|out of credits|insufficient/i;
const COUNTED = /\bcount\b|usage|quota|\bused\b|limit|credits?|daily|monthly/i;

// Calls that only read the request or tidy a value. A test of their result is not a check of who is asking.
const PLAIN = /^(?:get|has|json|text|formData|arrayBuffer|header|headers|cookies|trim|replace|replaceAll|split|slice|substring|startsWith|endsWith|includes|toLowerCase|toUpperCase|toString|String|Number|Boolean|parseInt|parseFloat|parse|stringify|entries|keys|values|isArray|isInteger|isFinite|isNaN|clone|test|match|URL|Date|now|some|every|filter|map|find|join|log|error|warn|env|if|safeParse|parseAsync|safeParseAsync|validate|toISOString|Set|Map|Array|Object|getHeader|URLSearchParams|TextDecoder|decode)$/;

/** Matches in a region. The bound is far past real code: it only limits what hostile text can cost. */
function* found(re, text, from, to, most = 1000) {
  let k = 0;
  for (const m of text.slice(from, to).matchAll(new RegExp(re.source, re.flags.includes("g") ? re.flags : `${re.flags}g`))) {
    if (++k > most) return;
    yield { index: from + m.index, text: m[0] };
  }
}

// Split a condition at its top-level || or &&.
function split(s, [a, b], op) {
  const out = [];
  let from = a;
  for (let i = a; i < b; i++) {
    const c = s.bare[i];
    if ((c === "(" || c === "[" || c === "{") && s.match[i] > 0) { i = s.match[i]; continue; }
    if (c === op[0] && s.bare[i + 1] === op[1]) { out.push([from, i]); from = i + 2; i++; }
  }
  out.push([from, b]);
  return out;
}
// ((x)) -> x, without a leading !
function unwrap(s, [a, b]) {
  for (let k = 0; k < 5; k++) {
    a = s.next(a);
    let e = s.prev(b - 1);
    if (s.bare[a] === "(" && s.match[a] === e) { a++; b = e; } else return [a, e + 1];
  }
  return [a, b];
}
const mentions = (text, names) => names.length > 0 && new RegExp(String.raw`(?<![\w$.])(?:${names.map(esc).join("|")})(?![\w$])`).test(text);

const ERRORISH = /err|fail|invalid|denied|unauth|missing|blocked|limited|exceeded|reached/i;

/**
 * One part of a condition: is it true exactly when the check behind `names` failed? `pos` is the place of the check
 * itself, for checks made inside the condition.
 */
function failsOn(s, range, names, pos) {
  const [a, b] = unwrap(s, range);
  const text = s.bare.slice(a, b);
  const has = mentions(text, names) || (pos >= a && pos < b);
  if (!has) return null;
  const ands = split(s, [a, b], "&&");
  if (ands.length > 1) return ands.every((r) => failsOn(s, r, names, pos) === "stop") ? "stop" : "maybe";
  const ors = split(s, [a, b], "||");
  if (ors.length > 1) return ors.some((r) => failsOn(s, r, names, pos) === "stop") ? "stop" : "maybe";
  // supabase.auth.getUser() always returns a data object: data.user is what's missing when nobody is signed in.
  if (/^!\s*data$/.test(text.trim())) return "maybe";
  if (/^!(?!!|=)/.test(text)) return "stop";
  if (/={2,3}\s*(?:null|undefined|false|0)\s*$|!={1,2}\s*true\s*$/.test(text)) return "stop";
  if (/!={1,2}(?!\s*(?:null|undefined|false)\b)/.test(text)) return "stop";
  const lone = /^([\w$]+)((?:\??\.[\w$]+)*)$/.exec(text.trim());
  if (lone && ERRORISH.test(lone[2] ? lone[2].split(".").pop() : lone[1])) return "stop";
  return "maybe";
}

const STOPS = /(?<![\w$.])(?:return|throw)(?![\w$])|(?<![\w$.])(?:redirect|notFound|unauthorized|forbidden)\s*\(/;
// SvelteKit's error(401) throws by itself.
const STOPS_SVELTE = new RegExp(String.raw`${STOPS.source}|(?<![\w$.])error\s*\(\s*[45]\d\d`);
const STOP = (s) => (/["']@sveltejs\/kit["']/.test(s.code) ? STOPS_SVELTE : STOPS);

/** Does this block end the request every time it runs? "throw", "return" or null. */
function stops(s, [a, b]) {
  for (const m of found(STOP(s), s.bare, a, Math.min(b, a + 6000))) {
    const f = s.fnAt(m.index);
    if (f && f.start >= a && f.end <= b + 1) continue;
    // Inside a nested branch, it only sometimes stops.
    let nested = false;
    for (const o of s.around(m.index)) { if (o <= a) break; if (s.bare[o] === "{" && ["if", "else", "for", "switch", "catch"].includes(s.blockKind(o))) nested = true; }
    if (nested || s.ifs.some((i) => i.start >= a && i.body[0] <= m.index && m.index < i.body[1] && i.body[1] <= b)) continue;
    return /^return/.test(m.text) ? "return" : "throw";
  }
  return null;
}

/** A throw inside a try whose catch carries on doesn't stop anything. */
function swallowed(s, at, to) {
  for (const o of s.around(at)) {
    if (s.bare[o] !== "{" || s.match[o] >= to || s.blockKind(o) !== "try") continue;
    const c = s.next(s.match[o] + 1);
    if (!/^catch(?![\w$])/.test(s.bare.slice(c, c + 6))) continue;
    let p = s.next(c + 5);
    if (s.bare[p] === "(") p = s.next(s.match[p] + 1);
    if (s.bare[p] !== "{" || s.match[p] < 0) return true;
    if (!stops(s, [p + 1, s.match[p]])) return true;
  }
  return false;
}

/** The ifs that end the request before `to` is reached: [{ if, how }]. always: false when the if itself may not run. */
export function stoppers(s, from, to) {
  const key = `${from}:${to}`;
  s._stops ??= new Map();
  if (s._stops.has(key)) return s._stops.get(key);
  const out = [];
  let k = 0;
  for (const i of s.ifs) {
    if (i.start < from) continue;
    if (i.start >= to || ++k > 2000) break;
    if (i.body[0] <= to && to < i.body[1]) continue;
    const run = s.runsBefore(i.start, to);
    if (run === "no") continue;
    const how = stops(s, i.body);
    if (!how || (how === "throw" && swallowed(s, i.start, to))) continue;
    out.push({ if: i, how, always: run === "yes", body: s.code.slice(i.body[0], Math.min(i.body[1], i.body[0] + 2000)) });
  }
  s._stops.set(key, out);
  return out;
}

/** The names a check's answer is kept in, and names set from those. */
function answerNames(s, at, to) {
  let names = [];
  void s.decls;
  for (const d of s.decls) if (d.init && d.init[0] <= at && at < d.init[1] && s.fnAt(d.start) === s.fnAt(at)) names = d.names;
  if (!names.length) {
    const before = s.bare.slice(Math.max(0, at - 300), at);
    const m = /(?:^|[;{}\n])\s*(?:\(\s*\{([^{}=;]{0,200})\}|([\w$]+))\s*=\s*(?:await\s+)?[\w$.\s(]*$/.exec(before);
    if (m) names = m[2] ? [m[2]] : m[1].split(",").map((x) => x.split(":").pop().trim()).filter((x) => /^[\w$]+$/.test(x));
  }
  names = names.slice(0, 20);
  for (let pass = 0; pass < 3; pass++) for (const d of s.decls) {
    if (!d.init || d.start < at || d.start >= to || d.names.every((n) => names.includes(n))) continue;
    const m = /^(?:\(\s*)?([\w$]+)(?:\s*[?!]?\.\s*[\w$]+)*[\s)!]*(?:(?:\?\?|\|\|)\s*(?:null|undefined)\s*)?$/.exec(s.bare.slice(d.init[0], Math.min(d.init[1], d.init[0] + 300)));
    if (m && names.includes(m[1]) && names.length < 40) names.push(...d.names.filter((n) => !names.includes(n)));
  }
  return names;
}

/**
 * Is the answer of the check at `at` acted on before `to`? "stop": a failed check always ends the request. "maybe": it
 * is looked at, or might be. "none": nothing looks at it. sameBack: `if (denied) return denied` also counts, for
 * helpers that hand back a ready-made refusal.
 */
export function actedOn(s, at, to, from, sameBack = false) {
  const run = s.runsBefore(at, to);
  if (run === "no") return "none";
  const names = answerNames(s, at, to);
  let best = "none";
  for (const st of stoppers(s, from, to)) {
    const [a, b] = st.if.cond;
    if (st.if.start < at && !(a <= at && at < b)) continue;
    let r = null;
    for (const part of split(s, st.if.cond, "||")) { const x = failsOn(s, part, names, at); if (x === "stop") { r = "stop"; break; } r ??= x; }
    if (r === "maybe" && sameBack && names.some((n) => new RegExp(String.raw`\breturn\s+${esc(n)}(?![\w$])`).test(st.body))) r = "stop";
    if (r === "stop" && st.always && run === "yes") return "stop";
    if (r) best = "maybe";
  }
  return best;
}

/** Names called between two points, leaving out functions that are only defined there. */
export function callsIn(s, from, to) {
  s._callsIn ??= new Map();
  const key = `${from}:${to}`;
  if (s._callsIn.has(key)) return s._callsIn.get(key);
  const out = [];
  s._callsIn.set(key, out);
  for (const m of found(/(?:(?<![\w$])([\w$]+)\s*\.\s*)?(?<![\w$])([\w$]+)\s*\(/, s.bare, from, to, 5000)) {
    const x = /(?:([\w$]+)\s*\.\s*)?([\w$]+)\s*\($/.exec(m.text);
    const at = m.index;
    const run = s.runsBefore(at, to);
    if (run === "no") continue;
    out.push({ ns: x[1] ?? null, name: x[2], index: at, open: at + m.text.length - 1, run });
  }
  return out;
}

// ---------- Where a value in a condition came from

/** The text of what a name was set to, following other names a few steps. */
function roots(s, text, at, depth = 0, seen = new Set()) {
  const out = [text];
  if (depth > 3) return out;
  for (const m of text.matchAll(/(?<![\w$.])([A-Za-z_$][\w$]*)(?![\w$]*\s*:)/g)) {
    if (seen.has(m[1]) || seen.size > 30) continue;
    seen.add(m[1]);
    const d = s.declOf(m[1], at);
    if (!d?.init) continue;
    const t = s.code.slice(d.init[0], Math.min(d.init[1], d.init[0] + 800));
    out.push(...roots(s, t, d.start, depth + 1, seen), ...[...d.defaults.values()]);
  }
  return out;
}

const HEADER = /\bheaders?\b|\.header\s*\(/i;
const FROM_REQUEST = /\b(?:req|request|ctx|c|event|body|searchParams|query)\b/;
const ENV = /\bprocess\.env\s*(?:\.\s*([A-Z_a-z0-9]+)|\[\s*["'`](\w+)["'`]\s*\])|\bDeno\.env\.get\s*\(\s*["'`](\w+)["'`]\s*\)|\b(?:env|c\.env|context\.env|Bun\.env)\s*\.\s*([A-Z][A-Z_0-9]+)/g;
const NOT_SECRET = /PUBLIC|^VITE_|^REACT_APP_|ANON|PUBLISHABLE|CLIENT_ID|SITE_KEY|_URL$|NODE_ENV|^PORT$|_ENV$|VERSION|REGION|ORIGIN|HOST|MODEL/;
export const envNames = (text) => [...text.matchAll(ENV)].map((m) => m[1] ?? m[2] ?? m[3] ?? m[4]);

/**
 * A request header compared with a secret only the server knows, where a mismatch ends the request: the usual guard on
 * a cron job. { v: "yes" | "unsure" | "no", note }.
 */
export function sharedSecret(s, from, to) {
  let best = { v: "no" };
  const list = stoppers(s, from, to);
  for (const st of list) {
    const parts = split(s, st.if.cond, "||");
    for (const part of parts) {
      const [a, b] = unwrap(s, part);
      const bare = s.bare.slice(a, b), text = s.code.slice(a, b);
      if (!/!==?/.test(bare) && !/^!\s*(?:await\s+)?[\w$.]*(?:timingSafeEqual|safeEqual|constantTime\w*|safeCompare|secureCompare)\s*\(/i.test(bare)) continue;
      const all = roots(s, text, a).join("\n");
      const secrets = envNames(all).filter((n) => !NOT_SECRET.test(n));
      if (!secrets.length) continue;
      const header = HEADER.test(all);
      if (!header && !FROM_REQUEST.test(all)) continue;
      const ands = split(s, [a, b], "&&").length > 1;
      // The secret isn't set: does the check still refuse?
      const names = [...bare.matchAll(/(?<![\w$.])([A-Za-z_$][\w$]*)/g)].map((m) => m[1]).filter((n) => { const d = s.declOf(n, a); return d?.init && envNames(s.code.slice(...d.init)).some((x) => secrets.includes(x)); });
      const missing = (r) => { const [x, y] = unwrap(s, r); const t = s.code.slice(x, y).trim(); return /^!/.test(t) && !/[=(]/.test(t.replace(/Deno\.env\.get\s*\([^)]*\)/, "")) && (mentions(t, names) || envNames(t).some((n) => secrets.includes(n))); };
      const refusesUnset = parts.some(missing) || list.some((o) => o !== st && o.always && o.if.start < st.if.start && split(s, o.if.cond, "||").some(missing)) || (/^!==?$/.test(/!==?/.exec(bare)?.[0] ?? "") && /^(?:req|request)\.headers\.get\s*\([^)]*\)\s*!==?\s*[\w$.]+$/.test(text.trim()));
      const fallback = /(?:process\.env\.\w+|Deno\.env\.get\s*\([^)]*\)|env\.[A-Z_]+)\s*(?:\|\||\?\?)\s*["'`]/.test(all);
      const why = ands ? "only under a condition, so it may let callers through" : fallback ? "but the secret has a default written in the code" : !refusesUnset ? `but if ${secrets[0]} isn't set, the comparison may let callers through` : !header ? "but the secret isn't read from a header" : !st.always ? "only in one branch" : null;
      if (!why) return { v: "yes", server: true, note: `Callers must send the server's secret (${secrets[0]}).` };
      best = { v: "unsure", note: `Callers are asked for the server's secret (${secrets[0]}), ${why}.` };
    }
  }
  return best;
}

/** An if that answers 401 or 403, or sends to the sign-in page, on something a function or a lookup returned. */
export function deniesOn(s, from, to, isOurs) {
  for (const st of stoppers(s, from, to)) {
    if (!DENY.test(st.body)) continue;
    const cond = s.code.slice(...st.if.cond);
    for (const t of roots(s, cond, st.if.start)) {
      for (const m of t.matchAll(/(?:([\w$]+)\s*\.\s*)?(?<![\w$])([\w$]+)\s*\(/g)) {
        if (PLAIN.test(m[2]) || /env|config|secret|api_?key/i.test(m[2])) continue;
        if (/\bawait\b/.test(t) || isOurs(m[1] ?? m[2])) return true;
      }
    }
  }
  return false;
}

/** An if that answers 429, or 402/403 after something was counted. Not one that passes on a provider's own 429. */
export function limitsOn(s, from, to) {
  for (const st of stoppers(s, from, to)) {
    const cond = s.code.slice(...st.if.cond);
    if (/\b(?:status|statusCode|code)\b|(?<!\d)4\d\d(?!\d)|\.ok\b/.test(cond) && !/\blimit/i.test(cond)) continue;
    if (TOO_MANY.test(st.body)) return "limit";
    if (PAY_OR_DENY.test(st.body) && COUNTED.test(roots(s, cond, st.if.start).join("\n"))) return "count";
  }
  return null;
}
export const denies = (text) => DENY.test(text);
export const saysTooMany = (text) => TOO_MANY.test(text) && /\b(?:return|throw|status|json|send)\b/.test(text);
export const saysDenied = (text) => DENY.test(text) || new RegExp(AUTH_KNOWN.source).test(text) || AUTH_THROWS.test(text);

/** A role check after sign-in: if (!isAdmin) return. Only on a value the server looked up, never one the caller sent. */
export function adminOnly(s, from, to, tainted) {
  for (const st of stoppers(s, from, to)) {
    if (!st.always) continue;
    for (const part of split(s, st.if.cond, "||")) {
      const ands = split(s, part, "&&");
      if (!ands.every((r) => {
        const [a, b] = unwrap(s, r);
        const text = s.code.slice(a, b).trim();
        const role = /^!\s*[\w$.?]*(?:is_?(?:super_?)?admin|isOwner|is_owner)\w*$/i.test(text) || /^[\w$.?]+\s*!==?\s*["'`](?:super[_-]?admin|admin|owner)["'`]$/i.test(text) || /^[\w$.?]*(?:is_?admin)\w*\s*(?:===?\s*false|!==?\s*true)$/i.test(text) || /^!\s*\(?\s*(?:await\s+)?[\w$.?]*(?:is_?admin|has_?role|require_?admin)\w*\s*\([^)]*\)\s*\)?$/i.test(text) || /^!\s*\[\s*(?:["'`](?:super[_-]?admin|admin|owner)["'`]\s*,?\s*)+\]\s*\.includes\s*\([\w$.?]+\)$/i.test(text);
        if (!role) return false;
        const root = [...text.replace(/["'`][^"'`]*["'`]/g, "").matchAll(/(?<![\w$.])([A-Za-z_$][\w$]*)/g)].map((m) => m[1]).filter((n) => n !== "await" && n !== "includes");
        if (!root.length || root.some((n) => tainted.has(n))) return false;
        const all = roots(s, text, a);
        if (/user_?metadata|unsafe_?metadata|raw_user_meta/i.test(all.join("\n"))) return false;
        if (all.slice(1).some((t) => /\b(?:req|request)\.(?:body|query|headers|json)|searchParams/.test(t))) return false;
        // The value has to come from somewhere: a lookup, or a call.
        return all.join("\n").includes("await") || /\(/.test(all.slice(1).join("\n"));
      })) continue;
      return true;
    }
  }
  return false;
}

// ---------- The answers for one hop: the code of one function that runs before the next step towards the call

const TELLS_WHO = /\breturn\s+(?:await\s+)?[\w$.?!]*(?:user|session|id|claims|payload|sub)\b/i;

/** Does this function check sign-in itself, and what happens when it fails? "throws", "returns", "looks" or null. */
function authFunction(s, f) {
  if (f._auth !== undefined) return f._auth;
  f._auth = null;
  let out = null;
  if ([...found(AUTH_THROWS, s.bare, f.bodyStart, f.end)].some((m) => s.runsBefore(m.index, f.end - 1) === "yes")) out = "throws";
  else for (const m of found(AUTH_KNOWN, s.bare, f.bodyStart, f.end)) {
    const at = m.index;
    if (s.fnAt(at) !== f && s.runsBefore(at, f.end - 1) === "no") continue;
    out ??= "looks";
    if (actedOn(s, at, f.end - 1, f.start) === "stop") {
      const st = stoppers(s, f.start, f.end - 1).filter((x) => x.if.start > at || (x.if.cond[0] <= at && at < x.if.cond[1]));
      out = st.length && st.every((x) => x.how === "throw") ? "throws" : "returns";
      break;
    }
    if (TELLS_WHO.test(s.bare.slice(at, f.end))) out = "returns";
  }
  return (f._auth = out);
}

// A helper's own call to something that reads who is asking: requireUserId(), authenticateStaff(), getCurrentUser().
const ASKS_WHO = /auth(?!or(?!i[sz]))|(?:require|ensure|assert|verify|check|validate)\w*(?:user|session|sign_?in|signed|log_?in|member|admin|account|staff)|^(?:get|fetch|read|load)?(?:current|server|signed_?in)*_?(?:user(?:_?id)?|session)$/i;
const NOT_WHO = /env|config|secret|api_?key|header|captcha|turnstile/i;
/**
 * A helper in the same file that may check sign-in in a way this check can't settle: it calls an imported sign-in
 * check, or refuses with a 401 or 403 itself. Only ever a reason to say "not sure", never a yes.
 */
function mayAskWho(s, f, imports, depth = 0) {
  const end = f.end - 1;
  for (const c of callsIn(s, f.bodyStart, end)) {
    if (c.ns && !imports.has(c.ns)) continue;
    if (imports.has(c.ns ?? c.name)) { if (ASKS_WHO.test(c.name) && !NOT_WHO.test(c.name)) return "calls"; continue; }
    const g = depth < 2 && s.functions.find((x) => x.name === c.name && x.how !== "arg" && x !== f);
    if (g && (authFunction(s, g) || mayAskWho(s, g, imports, depth + 1) === "calls")) return "calls";
  }
  for (const st of stoppers(s, f.start, end)) {
    const cond = s.code.slice(...st.if.cond);
    // Passing on a provider's own 401, or a key the server is missing, says nothing about the caller.
    if (/\b(?:status|statusCode)\b|(?<!\d)4\d\d(?!\d)|\.ok\b/.test(cond) || NOT_WHO.test(cond)) continue;
    if (DENY.test(st.body)) return "refuses";
  }
  return null;
}

// @supabase/server: withSupabase({ auth: "user" }, handler) turns a caller away before the handler runs, and
// createSupabaseContext(req, { auth }) hands back an error instead. The adapters for Hono and others work differently.
const SB_SERVER = /@supabase\/server(?:@[^/]*)?$/;
const SB_MODES = ["none", "publishable", "user", "secret"];
/** Who the settings let in, as the weakest mode: "none", "publishable", "user", "secret", or null when it can't be read. */
function sbMode(s, arg) {
  if (!arg) return null;
  const [a, b] = unwrap(s, arg);
  // Settings inside a setting (cors: { … }) say nothing about sign-in: blank them out.
  let depth = 0, bare = "", text = "";
  for (let i = a; i < b; i++) {
    const c = s.bare[i];
    if (c === "}" || c === ")") depth--;
    const inside = depth > 1 || (depth === 1 && (c === "}" || c === ")"));
    if (c === "{" || c === "(") depth++;
    bare += inside || depth > 1 ? " " : c;
    text += inside || depth > 1 ? " " : s.code[i];
  }
  bare = bare.trim();
  text = text.trim();
  // Settings kept in a variable, or added from somewhere else, could say anything.
  if (!/^\{[^]*\}$/.test(bare) || /\.\.\.|[{,]\s*\[/.test(bare)) return null;
  if (!/(?<![\w$.])["']?(?:auth|allow)["']?\s*[:,}]/.test(text)) return "user"; // the package's own default
  const m = /^\{(?:[^{}]*,)?\s*["']?(?:auth|allow)["']?\s*:\s*(["'][^"']*["']|\[[^\]]*\])\s*[,}]/.exec(text);
  const words = m && !/[^\s,[\]]/.test(m[1].replace(/(["'])[^"']*\1/g, "")) ? [...m[1].matchAll(/["']([^"']*)["']/g)].map((x) => SB_MODES.indexOf(x[1].replace(/^(publishable|secret):.+$/, "$1"))) : [];
  return words.length && !words.includes(-1) ? SB_MODES[Math.min(...words)] : null;
}
const sbImport = (imports, name, what) => { const v = imports.get(name); return !!v && v.imported === what && SB_SERVER.test(v.spec); };
/** Sign-in asked for by withSupabase around the handler at index i of a file. Null when it isn't used there. */
export function supabaseWrapper(s, imports, i) {
  for (const o of s.around(i)) {
    if (s.bare[o] !== "(") { if (s.blockKind(o) !== "") return null; continue; }
    if (!sbImport(imports, s.callee(o), "withSupabase")) continue;
    const args = s.args(o);
    const mode = args.length > 1 ? sbMode(s, args[0]) : null;
    if (mode === "secret") return { v: "yes", server: true, note: "Callers must send your project's secret key (withSupabase)." };
    if (mode === "user") return { v: "yes" };
    if (mode) return { v: "no" };
    return { v: "unsure", note: "withSupabase() checks the caller first, but its auth setting isn't written out here: it may ask for sign-in." };
  }
  return null;
}

/**
 * Sign-in in one hop. ctx: { s, file, from, to, imports, kind, project }. Returns { v, note, at }.
 */
export function signInHop(ctx) {
  const { s, from, to, imports } = ctx;
  let unsure = null;
  const maybe = (note) => { unsure ??= { v: "unsure", note }; };
  for (const m of found(AUTH_THROWS, s.bare, from, to)) {
    const run = s.runsBefore(m.index, to);
    if (run === "yes" && !swallowed(s, m.index, to)) return { v: "yes" };
    if (run !== "no") maybe("A sign-in check runs in one branch only.");
  }
  for (const m of found(AUTH_KNOWN, s.bare, from, to)) {
    const r = actedOn(s, m.index, to, from);
    if (r === "stop") return { v: "yes" };
    if (s.runsBefore(m.index, to) !== "no") maybe("Sign-in is read, but nothing seen stops the request when it fails.");
  }
  const calls = callsIn(s, from, to);
  const open = new Set(); // createSupabaseContext() calls that let anyone in
  for (const c of calls) {
    if (c.ns || !sbImport(imports, c.name, "createSupabaseContext")) continue;
    const mode = sbMode(s, s.args(c.open)[1]);
    if (mode === "none" || mode === "publishable") open.add(c.index);
    else if (mode && actedOn(s, c.index, to, from, true) === "stop") return { v: "yes", server: mode === "secret" };
  }
  for (const c of calls) {
    if (c.ns && c.ns !== "this") continue;
    const f = s.functions.find((x) => x.name === c.name && x.how !== "arg");
    if (!f || (f.start <= to && to < f.end)) continue;
    const a = authFunction(s, f);
    if (!a) {
      const how = mayAskWho(s, f, imports);
      if (how === "calls" || (how === "refuses" && actedOn(s, c.index, to, from, true) !== "none")) maybe(`${c.name}() may check sign-in; this check can't tell whether it always stops the request.`);
      continue;
    }
    if (a === "throws" && c.run === "yes" && !swallowed(s, c.index, to)) return { v: "yes" };
    if (a === "returns" && actedOn(s, c.index, to, from, true) === "stop") return { v: "yes" };
    maybe(`${c.name}() reads sign-in, but nothing seen stops the request when it fails.`);
  }
  const secret = sharedSecret(s, from, to);
  if (secret.v === "yes") return secret;
  if (secret.v === "unsure") maybe(secret.note);
  if (unsure) return unsure;

  const spec = (c) => imports.get(c.ns ?? c.name) ?? imports.get(c.name);
  const imported = calls.filter((c) => !open.has(c.index)).filter((c) => imports.has(c.name) || (c.ns && imports.has(c.ns)));
  // Any imported function handed the request before the paid call could be the sign-in check, whatever its name.
  const given = imported.filter((c) => /^\s*(?:req|request|event|c|ctx|context|headers\s*\(\s*\)|await\s+headers\s*\(\s*\))\s*[,)]/.test(s.bare.slice(c.open + 1, c.open + 80)));
  const handed = given[0];
  const named = imported.find((c) => AUTHISH.test(c.name));
  // One from a file whose name says sign-in, when its answer is tested and can end the request.
  const fromAuth = imported.find((c) => AUTHISH.test(spec(c).spec.split("/").pop()) && actedOn(s, c.index, to, from, true) !== "none");
  // Which one to name: the one whose answer can end the request, nearest to the paid call. That is where to look first.
  const likely = imported.filter((c) => given.includes(c) || AUTHISH.test(c.name));
  const ends = (how) => likely.findLast((c) => actedOn(s, c.index, to, from, true) === how);
  const c = ends("stop") ?? ends("maybe") ?? named ?? handed ?? fromAuth;
  if (c) return { v: "unsure", note: `${c.name}() comes from ${ctx.shown(spec(c).spec)}, which this check didn't read: it may check sign-in.` };
  if (deniesOn(s, from, to, (n) => imports.has(n) || s.functions.some((f) => f.name === n))) return { v: "unsure", note: "The request can be refused with a 401 or 403 (or sent to sign-in) after something is looked up: that may be a sign-in check." };
  // if (!locals.user) error(401): something that ran before the handler put the user there.
  if (ctx.framework && stoppers(s, from, to).some((st) => DENY.test(st.body) && /\b(?:locals|context|ctx)\b/.test(roots(s, s.code.slice(...st.if.cond), st.if.start).join("\n")))) return { v: "unsure", note: "The request is refused when a value set before this handler is missing: that may be a sign-in check." };
  return { v: "no" };
}

const COUNTS = /\bDate\s*\.\s*now\b|\brpc\b|\bcount|\bincr|\bused\b|\bhits\b|\bwindow(?!\s*\.)|\bremaining\b/i;
/** A request limit ("limit") or a spending cap ("budget") in one hop. */
export function limitHop(ctx, what) {
  const { s, file, from, to, imports, project } = ctx;
  const budget = what === "budget";
  const known = budget ? BUDGET_KNOWN : LIMIT_KNOWN, ish = budget ? BUDGETISH : LIMITISH;
  const label = budget ? "check a spending cap" : "limit requests";
  let unsure = null;
  const maybe = (note) => { unsure ??= { v: "unsure", note }; };
  const stopsAfter = (at) => stoppers(s, from, to).some((x) => x.always && x.if.start > at && (TOO_MANY.test(x.body) || (budget && PAY_OR_DENY.test(x.body))));
  // ratelimit.limit(id), not a query's own .limit(10).
  const onLimiter = (at) => {
    if (s.callee(s.bare.indexOf("(", at)).startsWith("().")) return false; // from("x").select().limit(10)
    const root = /^[\w$]*/.exec(s.bare.slice(s.calleeAt))[0];
    const d = s.declOf(root, at);
    return /limit|arcjet|^aj$|throttl/i.test(root) || (!!d?.init && /limit|arcjet/i.test(s.bare.slice(d.init[0], d.init[1]).split("(")[0]));
  };

  // Meterlock counts only when the gate's answer is checked: const gate = await guard.begin(...); if (!gate.ok) return
  if (gateIn(ctx)) return { v: "yes" };
  for (const m of found(known, s.code, from, to)) {
    if (s.bare[m.index] === " ") continue;
    const run = s.runsBefore(m.index, to);
    if (run === "no") continue;
    if (budget && /^if/.test(m.text)) {
      const st = stoppers(s, from, to).find((x) => x.if.start === m.index);
      if (st?.always) return { v: "yes" };
      maybe("A spending figure is looked at, but nothing seen always stops the request.");
    } else if (run === "yes" && (actedOn(s, m.index, to, from) === "stop" || stopsAfter(m.index))) return { v: "yes" };
    else maybe(`${budget ? "Credits or usage are" : "A request limit is"} looked up, but nothing seen stops the request.`);
  }
  if (!budget) {
    const lib = (t) => LIMIT_DEF.test(t);
    if (lib(s.code)) for (const m of found(LIMIT_USE, s.bare, from, to)) {
      const run = s.runsBefore(m.index, to);
      if (run === "no" || !onLimiter(m.index)) continue;
      if (run === "yes" && (/consume/.test(m.text) ? !swallowed(s, m.index, to) : actedOn(s, m.index, to, from) === "stop")) return { v: "yes" };
      maybe("A request limit is looked up, but nothing seen stops the request.");
    }
  }
  const calls = callsIn(s, from, to);
  for (const c of calls) {
    const f = !imports.has(c.name) && s.functions.find((x) => x.name === c.name && x.how !== "arg" && !(x.start <= to && to < x.end));
    if (!f) continue;
    const body = s.code.slice(f.start, f.end);
    if (known.test(body) && ish.test(c.name)) {
      const throws = stoppers(s, f.start, f.end - 1).some((x) => x.how === "throw" && x.always);
      if (c.run === "yes" && ((throws && !swallowed(s, c.index, to)) || actedOn(s, c.index, to, from, true) === "stop")) return { v: "yes" };
      maybe(`${c.name}() may ${label}, but nothing seen stops the request.`);
    } else if (!budget && saysTooMany(body)) maybe(`${c.name}() may ${label}.`);
    // acquireQuota(): counts something in a way this check can't follow, and its answer can end the request.
    else if (!budget && ish.test(c.name) && COUNTS.test(s.bare.slice(f.bodyStart, f.end)) && actedOn(s, c.index, to, from, true) !== "none") maybe(`${c.name}() may ${label}; this check can't tell how well it holds.`);
  }
  const hand = limitsOn(s, from, to);
  if (hand && (!budget || hand === "count")) maybe(budget ? "The request is refused after something is counted: that may be a spending cap." : "The request can be refused with a hand-written limit; this check can't tell how well it holds.");
  if (unsure) return unsure;
  for (const c of calls) {
    const v = imports.get(c.name) ?? (c.ns && imports.get(c.ns));
    if (!v) continue;
    const from_ = ctx.shown(v.spec);
    if (ish.test(c.name) || /["'](?:npm:)?meterlock(?:@[^"']*)?["']|meterlock/.test(v.spec)) return { v: "unsure", note: `${c.name}() comes from ${from_}, which this check didn't read: it may ${label}.` };
    if (!budget && v.target) {
      const d = project.definition(file, c.ns && imports.has(c.ns) ? c.ns : c.name, c.index);
      if (d?.fn && saysTooMany(d.s.code.slice(d.fn.start, d.fn.end))) return { v: "unsure", note: `${c.name}() comes from ${from_}: it may ${label}.` };
    }
  }
  return { v: "no" };
}

/** The variable holding Meterlock's answer, when it is checked: const gate = await guard.begin(...); if (!gate.ok) return. */
export function gateIn({ s, from, to }) {
  if (!METERLOCK.test(s.code)) return null;
  const region = s.bare.slice(from, to);
  const v = /\b(?:const|let|var)\s+([\w$]+)\s*=\s*await\s+[\w$.]+\.begin\s*\(/.exec(region)?.[1];
  if (!v) return null;
  const g = esc(v);
  return new RegExp(String.raw`if\s*\(\s*!\s*${g}\.ok\s*\)\s*\{?\s*(?:return|throw)\b|if\s*\(\s*${g}\.ok\s*===?\s*false\s*\)\s*\{?\s*(?:return|throw)\b`).test(region) ? v : null;
}

// ---------- Middleware items: what is named in app.use(...) or between a route's path and its handler

const HARMLESS = /^(?:express-session|cookie-parser|cookie-session|cors|helmet|morgan|compression|body-parser|multer|express)$/;

/** One middleware: { signIn, rateLimit, budget }, each { v, note }. */
export function middlewareItem(project, item, shown) {
  const { file, range: [a, b], sure } = item;
  const s = project.s(file);
  const text = s.code.slice(a, b), bare = s.bare.slice(a, b);
  const out = { signIn: { v: "no" }, rateLimit: { v: "no" }, budget: { v: "no" } };
  const set = (k, v, note) => {
    if (v === "yes" && !sure) { v = "unsure"; note = `${shown(first)} runs before some routes; this check can't tell whether this is one of them.`; }
    if (out[k].v !== "yes" && (v === "yes" || out[k].v === "no")) out[k] = { v, note };
  };
  const first = /[\w$.]+/.exec(bare)?.[0] ?? "Middleware";
  // app.use("/api/x", require("./routes/x")): another router at the same address. Its routes answer their own requests;
  // only something it runs for every request (router.use) can stand in front of this one.
  const mounted = /^\s*require\s*\(\s*["']([^"']+)["']\s*\)\s*$/.exec(text);
  const other = mounted && project.files.get(project.resolve(file, mounted[1]));
  if (other && /\bRouter\s*\(/.test(other)) {
    if (/\.\s*(?:use|all)\s*\(/.test(other)) set("signIn", "unsure", `${shown(mounted[1])} is mounted at the same address first and runs code for every request: it may check sign-in.`);
    return out;
  }
  if (AUTH_THROWS.test(text)) set("signIn", "yes");
  const inline = s.functions.find((f) => f.start >= a && f.start < b && f.how === "arg");
  const isInline = inline && inline.start <= s.next(a) + 1;
  const names = isInline ? [] : [...new Set([...bare.matchAll(/(?<![\w$.])([A-Za-z_$][\w$]*)((?:\s*\.\s*[\w$]+)*)/g)].filter((m) => !/^(?:new|async|await|function|true|false|null)$/.test(m[1])).map((m) => m[0].replace(/\s/g, "")))].slice(0, 8);
  const bodies = [];
  if (isInline) bodies.push({ name: "Middleware", text: s.code.slice(inline.start, inline.end) });
  // Only the middleware itself: in limiter({ handler: x }) that is limiter.
  const heads = names.filter((n) => { const at = bare.search(new RegExp(String.raw`(?<![\w$.])${esc(n.split(".")[0])}(?![\w$])`)); let depth = 0; for (const c of bare.slice(0, at)) { if (c === "(" || c === "{") depth++; else if (c === ")" || c === "}") depth--; } return depth === 0; });
  for (const n of heads) {
    const root = n.split(".")[0], last = n.split(".").pop();
    const imp = project.imports(file).get(root);
    if (imp && HARMLESS.test(imp.spec)) continue;
    if (/^passport\.(?:initialize|session)$/.test(n)) continue;
    if (imp && !imp.target) {
      if (LIMIT_PACKAGE.test(imp.spec)) { if (/\bglobal\s*:\s*false/.test(item.call ? s.code.slice(...item.call) : text)) set("rateLimit", "unsure", `${shown(n)} is set up, but not for every route.`); else set("rateLimit", "yes"); continue; }
      if (/^[.@~#]\/?/.test(imp.spec) && !/^@[\w-]+\//.test(imp.spec)) set("signIn", "unsure", `${shown(n)} runs before the handler and is defined elsewhere: it may check sign-in.`);
    }
    const d = project.definition(file, root, a);
    let body = null;
    if (d) {
      let r = d.fn ? [d.fn.start, d.fn.end] : d.init ?? null;
      if (last !== root) { const m = d.s.functions.find((f) => f.name === last); if (m) r = [m.start, m.end]; }
      body = r ? d.s.code.slice(r[0], Math.min(r[1], r[0] + 6000)) : d.s.code.slice(0, 20000);
      bodies.push({ name: n, text: body });
      if (d.init || d.fn) {
        const callee = /^(?:await\s+)?(?:new\s+)?([\w$]+)\s*(?:<[^>]*>)?\s*\(/.exec(body)?.[1];
        const from = callee && project.imports(d.file).get(callee);
        if (d.init && from && LIMIT_PACKAGE.test(from.spec)) { set("rateLimit", "yes"); continue; }
      }
    }
    if (AUTHISH.test(last) || AUTHISH.test(root)) set("signIn", "unsure", `${shown(n)} runs before the handler and is defined elsewhere: it may check sign-in.`);
    if (LIMITISH.test(last)) set("rateLimit", "unsure", `${shown(n)} runs before the handler and is defined elsewhere: it may limit requests.`);
    if (BUDGETISH.test(last)) set("budget", "unsure", `${shown(n)} runs before the handler and is defined elsewhere: it may check a spending cap.`);
  }
  if (LIMIT_KNOWN.test(text) && LIMIT_DEF.test(s.code)) set("rateLimit", "yes");
  for (const x of bodies) {
    if (saysDenied(x.text)) set("signIn", "unsure", `${shown(x.name)} runs before the handler: it may check sign-in.`);
    if (saysTooMany(x.text)) set("rateLimit", "unsure", `${shown(x.name)} runs before the handler: it may limit requests.`);
    if (BUDGET_KNOWN.test(x.text)) set("budget", "unsure", `${shown(x.name)} runs before the handler: it may check a spending cap.`);
  }
  return out;
}
