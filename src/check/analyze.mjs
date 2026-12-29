// Meterlock's code check over files held in memory: analyze(files) where files is a Map of POSIX path -> text.
// It finds every server-side place that calls a paid AI API (or another API billed per call), and for each one
// answers six questions with "yes", "no" or "not sure". It reads text only: it never runs, imports or evaluates
// the project's code, and makes no network call.
//
// "not sure" is the honest answer whenever the deciding code is somewhere this check can't read: an imported helper,
// a wrapper around the handler, a Next.js middleware file, an Express middleware defined in another file. A call is
// only reported clear when every answer is a plain yes found in the files it read.
import { browserKeys } from "./browser-keys.mjs";
import { IS_AI, LABEL, mayPay, paidCalls } from "./calls.mjs";
import { AUTHISH, BUDGETISH, BUDGET_KNOWN, LIMITISH, LIMIT_KNOWN, adminOnly, callsIn, denies, envNames, gateIn, limitHop, middlewareItem, saysTooMany, signInHop, supabaseWrapper } from "./guards.mjs";
import { callersKey, passOn, payloadText, readPayload, requestNames } from "./payload.mjs";
import { Project, esc, resolveLocal } from "./project.mjs";
import { TAN_FN, frameworkGates, gateCovers } from "./frameworks.mjs";
import { FILE_ROUTED, MIXED, Reach, segmentStart } from "./reach.mjs";
import { scan } from "./structure.mjs";

export const SEVERITIES = ["critical", "high", "medium", "low"];
export const QUESTIONS = [
  ["signIn", "sign-in"],
  ["rateLimit", "per-user/IP limit"],
  ["tokenCap", "token cap"],
  ["openProxy", "caller picks model/prompt"],
  ["budget", "spending cap"],
  ["botCheck", "bot check"],
];

const SKIP_CHECK_PATH = /(^|\/)(node_modules|\.next|dist|build|out|coverage|\.git|\.vercel|\.netlify|\.wrangler|\.svelte-kit|\.output)\//;
export const CODE_FILE = /\.([mc]?[jt]sx?|vue|svelte|astro)$/;
const BOT_KNOWN = /challenges\.cloudflare\.com\/turnstile|\bturnstile|recaptcha\/api\/siteverify|\brecaptcha|hcaptcha\.com\/siteverify|\bcheckBotId\s*\(|\bdetectBot\s*\(|\bturnstileCheck\s*\(|\bbotCheck\s*:/i;
const BOTISH = /captcha|turnstile|\bbot|human|challenge/i;
const SIZE_LIMIT = /\.length\s*>|content-length|\.max\s*\(\s*\d|\.slice\s*\(\s*0\s*,|maxBodyBytes|\bbodyLimit\b|limit\s*:\s*["']\d+\s*[km]b["']/i;

// ---------- Small text tools

const UNSAFE = /[\u0000-\u001f\u007f-\u009f\u061c\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g;
// Anything that could move the cursor, recolour a terminal or hide text is shown as "?". (From greenlitlab's shown().)
export const shown = (s) => String(s).replace(UNSAFE, "?");
const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/** Comments become spaces (newlines kept), so positions and line numbers still match the original text. */
export const stripComments = (text) => scan(text).code;

function lineIndex(text) {
  const starts = [0];
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) starts.push(i + 1);
  return (idx) => {
    let lo = 0, hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (starts[mid] <= idx) lo = mid; else hi = mid - 1;
    }
    return lo + 1;
  };
}

// ---------- Where code runs

const SERVER_DIR = /(^|\/)(supabase\/functions|netlify\/(?:edge-)?functions|functions|api|server|backend|workers?|lambda|scripts|pages\/api)\//;
function isClient(name, code) {
  if (!CODE_FILE.test(name)) return false;
  if (/^[ \t]*["']use client["']/m.test(code)) return true;
  if (SERVER_DIR.test(name) || /^api\//.test(name) || /(^|\/)app\/(?:.*\/)?route\.[mc]?[jt]sx?$/.test(name) || /\.server\.[mc]?[jt]sx?$/.test(name)) return false;
  if (/^[ \t]*["']use server["']/m.test(code) || /\bimport\s+["']server-only["']/.test(code)) return false;
  if (/\.(vue|svelte|astro|[jt]sx)$/.test(name)) return true;
  return /(^|\/)(src|components|app|pages|client|frontend|web|public|lib|hooks|utils)\//.test(name) && /\bimport\.meta\.env\b|\bprocess\.env\.(?:NEXT_PUBLIC_|REACT_APP_|EXPO_PUBLIC_|VITE_)|\bfrom\s+["']react["']|\bdocument\.|\bwindow\./.test(code);
}

// Old copies of code kept in the project: a folder or a file name that says so. A framework's own route folders are
// live whatever a route is called (app/api/archive/route.ts), so only what comes before them counts there.
const OLD_DIR = /(^|\/)(?:[\w-]*[_-])?(?:archived?|backups?|old|deprecated|obsolete)(?:[_-]?\d[\w-]*)?\//i;
const OLD_FILE = /(?:[-_.](?:backup|bak|old|deprecated|copy)\d*)\.[\w.]+$/i;
function isOldCopy(name, kind) {
  if (kind && FILE_ROUTED.test(kind)) {
    const root = /^(.*?)(?:supabase\/functions|netlify\/(?:edge-)?functions|(?:src\/)?(?:app|pages)|src\/routes|server\/(?:api|routes)|functions|api)\//.exec(name)?.[1] ?? "";
    return OLD_DIR.test(root);
  }
  return OLD_DIR.test(name) || OLD_FILE.test(name);
}

// An example or a documentation site kept next to the app: examples/chat/src/..., docs/src/... Only what comes before
// the app's own folders counts, so a route called /docs or /example is as live as any other.
function sideFolder(name, kind) {
  if (/^(?:Supabase|Netlify)/.test(kind ?? "")) return null;
  const root = /^(.*?)(?:^|\/)(?:src|app|pages|server|api|functions|routes|lib)\//.exec(name)?.[1] ?? "";
  return /(?:^|\/)(examples?|docs)(?:\/|$)/i.exec(root)?.[1] ?? null;
}

// Next.js middleware.ts (proxy.ts from Next.js 16): does it run for this route? "yes", "maybe" or "no".
function nextCovers(mw, kind, route) {
  const code = mw.code;
  const at = /\bmatcher\s*:\s*/.exec(code);
  if (!at) return "maybe";
  const list = code.slice(at.index + at[0].length);
  const value = list[0] === "[" ? list.slice(0, (list.indexOf("]") + 1 || 2000)) : list.slice(0, 500).split(/[\n}]/)[0];
  const paths = [...value.matchAll(/(["'`])((?:(?!\1)[^\\]|\\.)*)\1/g)].map((m) => m[2]);
  if (!paths.length || /\b(?:has|missing|source|locale)\s*:/.test(value)) return "maybe";
  let out = "no";
  for (const p of paths) {
    const all = /^\/?(?:\(\.\*\)|:[\w]+\*)$/.test(p);
    const except = /^\/\(\(\?!(.*)\)\.[*+]\)$/.exec(p);
    if (kind === "Server action") {
      // A server action answers a POST to any page, so only a matcher for every page can be in front of it.
      if (all || (except && except[1].split("|").every((x) => /^(?:api|_next|static|favicon|images?|assets|public|robots|sitemap|manifest|\.|\\|[^a-z]*(?:svg|png|jpe?g|gif|webp|ico)\b|\(|\*)/i.test(x.trim())))) return "maybe";
      continue;
    }
    if (all) return "maybe";
    if (except) { if (!except[1].split("|").some((x) => /^api(?:\/|$)/.test(x.trim()) && route.startsWith("/api/"))) return "maybe"; continue; }
    const base = p.replace(/\/(?::[\w]+[*+?]?|\(\.\*\)|\*)$/, "");
    if (/[:(*+?[]/.test(base)) return "maybe";
    if (route === base || route.startsWith(`${base}/`) || /\[/.test(route.slice(0, base.length + 1))) return "maybe";
  }
  return out;
}
const appRoot = (name) => /^((?:.*?\/)??)(?:src\/)?(?:app|pages)\//.exec(name)?.[1] ?? null;
const routeOf = (name) => `/${name.replace(/^(?:.*?\/)?(?:app|pages)\//, "").replace(/(?:^|\/)route\.\w+$|\.\w+$/, "").replace(/\([^)]*\)\//g, "")}`;

// ---------- The questions, for one way in

const MAX_CALLS = 300;
const PUBLIC_NAME = /PUBLIC|^(?:VITE|REACT_APP)_|^(?:NODE_ENV|PORT|MODE|DEV|PROD)$/;
const FRAMEWORK = /^(?:TanStack|Remix|SvelteKit|Nuxt)/;
const WORST = { no: 0, unsure: 1, yes: 2 };
/** Several places mount this router: what they agree on, or "unsure". */
function agree(list) {
  if (list.every((x) => x.v === list[0].v)) return list[0];
  return { v: "unsure", note: "This route is set up in more than one place, and only some of them have this check." };
}
const best = (list) => list.reduce((a, b) => (WORST[b.v] > WORST[a.v] ? b : a), { v: "no" });

function ask({ project, reach, call, file, way, env }) {
  const { entry } = way;
  const kind = entry.kind;
  const notes = [];
  const last = project.s(file);
  const hops = way.hops;
  const ctxs = hops.map((h) => ({ s: project.s(h.file), file: h.file, from: h.from, to: h.to, imports: project.imports(h.file), project, shown, framework: FRAMEWORK.test(kind) }));

  // Values from the request, carried from hop to hop. sure: read from the request in that function. via: passed in.
  let crossed = false, passedAny = false;
  hops.forEach((h, i) => {
    const s = project.s(h.file);
    h.names = { sure: requestNames(s, h.to, i === 0 ? kind : null, h.fn), via: new Set() };
    if (!i || !h.fn) return;
    const prev = hops[i - 1];
    if (prev.file !== h.file) crossed = true;
    const got = passOn(project.s(prev.file), prev.callOpen ?? -1, new Set([...prev.names.sure, ...prev.names.via]), s, h.fn);
    if (got.any && crossed) passedAny = true;
    // In one file the values are followed exactly; from another file they are "may be".
    for (const n of got.names) (crossed ? h.names.via : h.names.sure).add(n);
    const more = requestNames(s, h.to, null, h.fn);
    for (const n of more) h.names.sure.add(n);
  });
  const end = hops[hops.length - 1];

  // What runs before the handler: middleware on the route and above it, wrappers, Next.js middleware, Nest guards.
  const { chains, mounted } = reach.chains(entry);
  const items = chains.map((c) => c.map((item) => middlewareItem(project, item, shown)));
  const wrapper = (re, label) => { const w = (entry.wrappers ?? []).find((x) => re.test(x)); return w ? { v: "unsure", note: `The handler is wrapped in ${w}(), defined elsewhere: it may ${label}.` } : { v: "no" }; };
  const outside = (key, re, label) => {
    const list = [agree(items.map((c) => best(c.map((x) => x[key])))), wrapper(re, label)];
    if (entry.cut) list.push({ v: "unsure", note: `There are more ways to this call than this check follows: one of them may ${label}, or may not.` });
    if (!mounted) list.push({ v: "unsure", note: `The code that puts this route on the server wasn't found: it may ${label}.` });
    if (entry.nest) {
      const guards = `${entry.nest.text}\n${env.nestGlobal()}`;
      if (key === "signIn" && /UseGuards|APP_GUARD|useGlobalGuards/.test(guards)) list.push({ v: "unsure", note: "A NestJS guard is set up for this route or for the whole app: it may check sign-in." });
      if (key === "rateLimit" && /Throttl|rateLimit/i.test(guards)) list.push({ v: "unsure", note: "A request limit is set up for this route or for the whole app: this check can't tell how it applies here." });
    }
    return best(list);
  };
  const answer = (inHops, key, re, label) => {
    const r = best([...inHops, outside(key, re, label)]);
    if (r.note && !notes.includes(r.note)) notes.push(r.note);
    return r.v;
  };

  // 1. Sign-in
  const mw = env.nextMiddleware(entry.file);
  const nextRuns = mw && /^(Next\.js|Server action)/.test(kind) ? nextCovers(mw, kind, routeOf(entry.file)) : "no";
  const signs = ctxs.map(signInHop);
  if (nextRuns !== "no") signs.push({ v: "unsure", note: `${mw.name} runs before this route; this check can't tell whether it checks sign-in here.` });
  const sdk = supabaseWrapper(project.s(entry.file), project.imports(entry.file), entry.at ?? entry.fn?.start ?? hops[0].to);
  if (sdk) signs.push(sdk);
  const gates = env.gates(kind, entry.file);
  for (const g of gates) if (g.mayRefuse) signs.push({ v: "unsure", note: `${shown(g.name)} runs before this route: it may check sign-in.` });
  const signIn = answer(signs, "signIn", AUTHISH, "check sign-in");
  const admin = signIn === "yes" && ctxs.some((c, i) => adminOnly(c.s, c.from, c.to, new Set([...hops[i].names.sure, ...hops[i].names.via])));
  // A caller that must hold the server's own secret is a scheduled job, a webhook or another function, not a user.
  const server = signs.some((x) => x.v === "yes" && x.server);
  if (admin) notes.push("Only admins get through: a role check stops everyone else.");
  if (kind === "Supabase edge function" && signIn !== "yes") {
    const fn = /supabase\/functions\/([^/]+)\//.exec(entry.file)?.[1];
    if (fn && env.noVerifyJwt.has(fn)) notes.push(`verify_jwt is off for ${fn}, so not even the public anon key is needed.`);
    else notes.push("verify_jwt (on by default) isn't sign-in: the public anon key in your web app passes it.");
  }

  // 2. Per-user or per-IP limit, and 5. spending cap
  const fromNext = (re, label) => (nextRuns !== "no" && re.test(mw.code) ? [{ v: "unsure", note: `${mw.name} may ${label} for this route.` }] : gates.filter((g) => re.test(g.code) || (re === LIMIT_KNOWN && saysTooMany(g.code))).map((g) => ({ v: "unsure", note: `${shown(g.name)} may ${label} for this route.` })));
  const rateLimit = answer([...ctxs.map((c) => limitHop(c, "limit")), ...fromNext(LIMIT_KNOWN, "limit requests")], "rateLimit", LIMITISH, "limit requests");
  const budget = answer([...ctxs.map((c) => limitHop(c, "budget")), ...fromNext(BUDGET_KNOWN, "check a spending cap")], "budget", BUDGETISH, "check a spending cap");

  // 3, 4: read where the paid call is made.
  const ai = IS_AI[call.provider];
  const gate = gateIn(ctxs[ctxs.length - 1]);
  const text = payloadText(last, call, new Set([...end.names.sure, ...end.names.via]));
  const guarded = !!gate && new RegExp(String.raw`\b${gate}\.body\b`).test(text);
  let tokenCap = ai ? "no" : "n/a", openProxy = ai ? "no" : "n/a";
  if (ai && guarded) tokenCap = "yes";
  else if (ai) {
    const sure = readPayload(last, call, end.names.sure, text);
    const all = end.names.via.size ? readPayload(last, call, new Set([...end.names.sure, ...end.names.via]), text) : sure;
    tokenCap = sure.tokenCap === "yes" && all.tokenCap === "no" && !sure.freeTokens ? "unsure" : sure.tokenCap;
    if (sure.freeTokens) notes.push("The caller sets max_tokens.");
    else if (tokenCap === "unsure") notes.push("max_tokens comes from the code that calls this; check that the caller can't set it.");
    if (sure.model || sure.passthrough || sure.prompt) {
      openProxy = "yes";
      if (sure.model) notes.push("The caller picks the model.");
      if (sure.passthrough) notes.push("The request body goes to the provider as it came in.");
      if (sure.prompt) notes.push("The caller writes the whole prompt, with no instructions fixed by your server.");
    } else if (passedAny || all.model || all.passthrough || all.prompt) {
      openProxy = "unsure";
      notes.push(`The request is passed to ${shown(file)}; check what it lets the caller choose.`);
    }
  }

  // 6. Bot check: only asked when strangers can reach it.
  const regions = ctxs.map((c) => c.s.code.slice(c.from, c.to)).join("\n");
  const above = chains.flat().map(({ file: f, range: [a, b] }) => project.s(f).code.slice(a, b)).join("\n");
  let botCheck = "n/a";
  if (signIn !== "yes") {
    botCheck = BOT_KNOWN.test(`${regions}\n${above}`) ? "yes" : "no";
    if (botCheck === "no") for (const c of ctxs) {
      const m = callsIn(c.s, c.from, c.to).find((x) => BOTISH.test(x.name) && (c.imports.has(x.name) || c.imports.has(x.ns)));
      if (m) { botCheck = "unsure"; notes.push(`${m.name}() may be a bot check; this check didn't read it.`); break; }
    }
  }
  const own = callersKey(project, hops, call, text);
  if (own === "yes") notes.push("The caller sends their own key, so this doesn't spend yours.");
  if (own === "unsure") notes.push("The caller can send their own key, but this SDK uses the server's key when none is sent.");
  if (ai && !guarded && !SIZE_LIMIT.test(`${above}\n${regions}\n${text}`)) notes.push("No size limit on the input was seen.");
  return { answers: { signIn, rateLimit, tokenCap, openProxy, budget, botCheck }, notes, admin, server, own };
}

// Could this turn a request away: it says so itself, a file it uses does, or it names a sign-in helper that wasn't read.
function mayRefuse(project, g) {
  if (denies(g.code) || /\bsequence\s*\([^)]{0,500}(?:auth|guard|protect)/i.test(g.code)) return true;
  for (const [local, v] of project.imports(g.name)) {
    if (v.target ? denies(project.files.get(v.target)) : /auth|guard|protect|require/i.test(local) && /middleware|handle|guard|protect|require/i.test(local)) return true;
  }
  return [...g.code.matchAll(/\bexport\s*\{[^}]{0,500}\}\s*from\s*["']([^"']+)["']/g)].some((m) => { const t = resolveLocal(g.name, m[1], project.files); return !t || denies(project.files.get(t)); });
}

// ---------- Ranking
// Workers AI is called through a binding: there is no key, and the bill goes to the Cloudflare account.
const keyOf = (p) => (p === LABEL["workers-ai"] ? `${p} account` : `${p} key`);

// Rules in order: the first that matches is the finding. yes = the answer is "yes"; unsure counts as no here.
const RULES = [
  ["open-proxy-no-limit", "critical", (a) => !a.signIn && !a.rateLimit && !a.budget && a.openProxy, (p) => `An open proxy to your ${keyOf(p)} with no limit`],
  ["public-no-limit", "critical", (a) => !a.signIn && !a.rateLimit && !a.budget, (p) => `Anyone can call your ${keyOf(p)} with no limit`],
  ["public-no-budget", "high", (a) => !a.signIn && !a.budget, (p) => `Anyone can call your ${keyOf(p)}; there is a request limit but no spending cap`],
  ["signed-in-open-proxy", "high", (a) => a.signIn && a.openProxy && !a.rateLimit && !a.budget, (p) => `Any signed-in user can use your ${keyOf(p)} for anything, with no limit`],
  ["public-no-rate-limit", "medium", (a) => !a.signIn && !a.rateLimit, (p) => `Anyone can call your ${keyOf(p)}; there is a spending cap but no request limit`],
  ["signed-in-no-limit", "medium", (a) => a.signIn && !a.rateLimit && !a.budget, (p) => `Signed-in users can call your ${keyOf(p)} with no limit`],
  ["no-token-cap", "medium", (a) => a.tokenCap === false, (p) => `Calls to ${p} have no fixed cap on output tokens`],
  ["partial-limit", "low", (a) => !a.rateLimit || !a.budget, (p) => `Calls to ${p} have ${"a"} request limit or a spending cap, not both`],
  ["public-no-bot-check", "low", (a) => !a.signIn && a.botCheck === false, (p) => `Strangers can call ${p} through this with no bot check`],
  ["caller-picks-model", "low", (a) => a.openProxy, (p) => `Callers can pick the ${p} model or write the whole prompt`],
];
export const RULE_IDS = RULES.map(([id, sev]) => ({ id, severity: sev }));

// Outside the list above: what makes a finding small whatever the answers are.
const SMALL = {
  "callers-own-key": (p) => `Anyone can use this route to call ${p} with their own key`,
  "not-billed": (p) => `Anyone can make this ${p} request; it isn't billed per call`,
  "admin-no-limit": (p) => `Admins can call your ${keyOf(p)} with no limit`,
  "server-no-limit": (p) => `Only callers with your server's secret can use your ${keyOf(p)}; there is no limit`,
};
for (const id of Object.keys(SMALL)) RULE_IDS.push({ id, severity: "low" });

function judge(answers) {
  // pessimistic: unsure is no. optimistic: unsure is yes. A finding is sure when the optimistic reading finds it too.
  const read = (opt) => {
    const a = {};
    for (const [k, v] of Object.entries(answers)) {
      if (v === "n/a") a[k] = k === "tokenCap" || k === "botCheck" ? null : false;
      else if (k === "openProxy") a[k] = v === "yes" || (!opt && v === "unsure");
      else a[k] = v === "yes" || (opt && v === "unsure");
    }
    if (a.tokenCap !== null) a.tokenCap = a.tokenCap ? true : false;
    if (a.botCheck !== null) a.botCheck = a.botCheck ? true : false;
    return a;
  };
  const first = (a) => RULES.find(([, , test]) => test(a));
  const worst = first(read(false));
  if (!worst) return null;
  const best = first(read(true));
  if (best && best[0] === worst[0]) return { rule: worst, sure: true };
  // The sure reading is as bad as the worst one: report the sure one, so a certain problem isn't shown as a guess.
  if (best && best[1] === worst[1]) return { rule: best, sure: true };
  return { rule: worst, sure: false };
}

// ---------- Fix prompts

const PLATFORM_HINT = {
  "Supabase edge function": "a Supabase edge function (Deno). Use supabaseStore with the migration in migrations/meterlock.sql, and platform: \"supabase\"",
  "Next.js route handler": "a Next.js route handler. Use platform: \"vercel\" if it runs on Vercel (otherwise \"node\"), with upstashStore or supabaseStore",
  "Next.js API route": "a Next.js API route. Use platform: \"vercel\" if it runs on Vercel (otherwise \"node\"), with upstashStore or supabaseStore",
  "Server action": "a Next.js server action. Call guard.begin() at the top of the action with the signed-in user's id, using upstashStore or supabaseStore",
  "Vercel function": "a Vercel function. Use platform: \"vercel\" with upstashStore or supabaseStore",
  "Netlify function": "a Netlify function. Use platform: \"netlify\" with upstashStore or supabaseStore",
  "Cloudflare Worker": "a Cloudflare Worker. Use platform: \"cloudflare\" with durableObjectStore",
  "Cloudflare Pages function": "a Cloudflare Pages function. Use platform: \"cloudflare\" with durableObjectStore",
  "Express route": "an Express route. Use guard.express() after express.json({ limit: \"32kb\" }), platform: \"node\", and upstashStore or supabaseStore",
  "TanStack server function": "a TanStack Start server function. Call guard.begin() at the top of the handler with the signed-in user's id, using upstashStore or supabaseStore (durableObjectStore on Cloudflare)",
  "TanStack server route": "a TanStack Start server route. Use upstashStore or supabaseStore, or platform: \"cloudflare\" with durableObjectStore if it runs on Cloudflare",
  "Remix or React Router route": "a Remix or React Router action or loader. Use platform: \"vercel\" if it runs on Vercel (otherwise \"node\"), with upstashStore or supabaseStore",
  "SvelteKit route": "a SvelteKit server route. Use platform: \"vercel\" if it runs on Vercel (otherwise \"node\"), with upstashStore or supabaseStore",
  "Nuxt server route": "a Nuxt server route. Use platform: \"vercel\" if it runs on Vercel (otherwise \"node\"), with upstashStore or supabaseStore",
  "Server route": "a Node server route. Use platform: \"node\" with upstashStore or supabaseStore",
};

function fixPrompt(e, ruleId) {
  const where = `${e.file}:${e.line}`;
  const p = e.providerLabel;
  if (ruleId === "callers-own-key") return `${where} calls ${p} with a key the caller sends. That doesn't spend mine, but check that it never falls back to my key when none is sent, that the key is never logged or stored, and that the route can't be used to test stolen keys in bulk (limit requests per IP). Show me the change and list the files you edited.`;
  if (ruleId === "not-billed") return `${where} makes a ${p} request that isn't billed per call, but it uses my key and anyone may be able to reach it. Check the user is signed in (and an admin, if it changes settings) before anything else, and return 401 if not. Don't show me any key values. Show me the change and list the files you edited.`;
  if (ruleId === "server-no-limit") return `${where} calls ${p} for callers that send my server's secret: a scheduled job, a webhook or another function. Strangers can't reach it, but a job that loops or a leaked secret could still run up my bill. Add a daily spending cap in total, and limit how often it can run. Don't show me any key values. Also set a monthly spending limit in the provider's dashboard. Show me the change and list the files you edited.`;
  const steps = [];
  if (e.answers.signIn !== "yes") steps.push(`first find everything that calls this and tell me who that is. If only signed-in users do, check the user is signed in before anything else and return 401 if not (verify their token on the server; a public anon key is not a sign-in). If a webhook calls it, verify the sender's signature. If a scheduled job or another function calls it, require a secret only they know, and set it in the caller before the check goes live. If visitors use it without signing in, don't add a sign-in: the limits below, for each address and for the whole app, are what protects my bill`);
  if (e.answers.rateLimit !== "yes") steps.push("limit requests per user and per IP (for example 20 a minute)");
  if (e.answers.budget !== "yes") steps.push("set a daily spending cap per user and in total, reserved before the call and settled with the real usage after it");
  if (e.answers.tokenCap === "no") steps.push("fix max_tokens on the server (for example 1024) and ignore any value the caller sends");
  if (e.answers.openProxy !== "no" && e.answers.openProxy !== "n/a") steps.push("pick the model on the server from a short allow-list, and keep the instructions (system prompt) on the server so the caller only sends their own message");
  if (e.answers.botCheck === "no" && e.answers.signIn !== "yes") steps.push("add a bot check such as Cloudflare Turnstile to the form that calls it, verified on the server");
  const intro = ruleId === "open-proxy-no-limit"
    ? `${where} calls ${p} for anyone who asks, lets them choose what to send, and has no limit, so strangers can run up my bill.`
    : `${where} calls ${p} and is missing limits that stop someone running up my bill.`;
  return [
    `${intro} Don't show me any key values.`,
    `Put a limiter in front of the ${p} call: the Meterlock middleware if this project has a copy (a small file with no dependencies; it isn't on npm, so don't install it), or the same checks by hand:`,
    ...steps.map((s, i) => `${i + 1}. ${s[0].toUpperCase()}${s.slice(1)}.`),
    `This is ${PLATFORM_HINT[e.kind] ?? "server code. Pick the platform it runs on and a shared store (upstashStore or supabaseStore)"}. With the middleware, read the model and max_tokens from gate.body, and call gate.settle() with the usage from the reply.`,
    "Also set a monthly spending limit in the provider's dashboard. Show me the change and list the files you edited.",
  ].join("\n");
}

// ---------- The whole check

/**
 * analyze(files, { skipped }) -> { endpoints, findings, oldCopies, unconnected, stats }
 * files: Map of POSIX path (relative to the project) -> text. Paths are trusted to be clean; contents are not.
 */
export function analyze(files, opts = {}) {
  const names = [...files.keys()].filter((n) => !SKIP_CHECK_PATH.test(n)).sort(cmp);
  const project = new Project(files, names.filter((n) => CODE_FILE.test(n)));
  const clients = new Map();
  const clientFile = (n) => { if (!clients.has(n)) clients.set(n, isClient(n, project.s(n).code)); return clients.get(n); };
  // For following calls, a file that is set up as a server is one, whatever else it mentions.
  const browserOnly = (n) => clientFile(n) && !reach.kindOf(n);
  const reach = new Reach(project, { isClient: browserOnly });
  const lines = new Map();
  const lineAt = (n, i) => { if (!lines.has(n)) lines.set(n, lineIndex(files.get(n))); return lines.get(n)(i); };

  const noVerifyJwt = new Set();
  const middleware = new Map(); // the app's folder -> its Next.js middleware
  for (const n of names) {
    const m = /^((?:.*?\/)??)(?:src\/)?(middleware|proxy)\.[mc]?[jt]s$/.exec(n);
    if (m && (m[2] === "middleware" || /\bexport\s+(?:(?:async\s+)?function|const)\s+proxy\b|\bexport\s+default\b|\bas\s+proxy\b/.test(files.get(n)))) { const root = m[1]; if (!middleware.has(root) || m[2] === "middleware") middleware.set(root, { name: n, code: project.s(n).code }); }
    if (/(^|\/)supabase\/config\.toml$/.test(n)) {
      let fn = null;
      for (const line of files.get(n).split(/\r?\n/)) {
        const h = /^\s*\[functions\.([\w-]+)\]/.exec(line);
        if (h) fn = h[1];
        else if (/^\s*\[/.test(line)) fn = null;
        else if (fn && /^\s*verify_jwt\s*=\s*false\b/.test(line)) noVerifyJwt.add(fn);
      }
    }
  }
  let nest = null;
  const gates = new Map();
  const env = {
    noVerifyJwt,
    gates: (kind, file) => {
      if (!gates.has(kind)) gates.set(kind, frameworkGates(kind, files, project.names).map((g) => ({ ...g, mayRefuse: mayRefuse(project, g) })));
      return gates.get(kind).filter((g) => gateCovers(kind, g.name, file, files));
    },
    nextMiddleware: (file) => middleware.get(appRoot(file) ?? "") ?? middleware.get("") ?? null,
    nestGlobal: () => (nest ??= project.names.filter((n) => !isTestPath(n) && /APP_GUARD|useGlobalGuards|NestFactory/.test(files.get(n))).map((n) => files.get(n)).join("\n")),
  };
  // TanStack only puts a server function online when the app uses it. Any mention of its name anywhere counts as use.
  const unused = (e) => {
    const s = project.s(e.file), at = e.fn?.start ?? e.at;
    const d = at === undefined ? null : s.decls.find((x) => x.init && x.init[0] <= at && at < x.init[1] && !s.fnAt(x.start));
    if (!d || d.names.length !== 1 || !project.exportedAs(e.file, d.names[0]).length) return false;
    if (project.exportedAs(e.file, d.names[0]).some((n) => n !== d.names[0])) return false;
    const re = new RegExp(String.raw`(?<![\w$])${esc(d.names[0])}(?![\w$])`);
    const own = s.code.slice(0, d.start) + s.code.slice(d.init[1]);
    return !re.test(own) && !project.names.some((n) => n !== e.file && !isTestPath(n) && files.get(n).includes(d.names[0]) && re.test(project.s(n).code));
  };
  const hasSupabase = names.some((n) => /^supabase\//.test(n));

  // A page file with no route in it: its paid calls run in the browser, unless they use a key only a server has.
  const inBrowser = (n, call) => {
    if (!clientFile(n) || (reach.kindOf(n) && !MIXED.has(reach.kindOf(n)))) return false;
    const s = project.s(n);
    if (/^[ \t]*["']use client["']/m.test(s.code)) return true;
    return call.how === "sdk" ? /dangerouslyAllowBrowser/.test(s.code) || !envNames(s.code).some((x) => !PUBLIC_NAME.test(x)) : !envNames(s.code).some((x) => !PUBLIC_NAME.test(x));
  };

  // Every paid call, and every way a request gets to it.
  const groups = new Map();
  const skipped = [...(opts.skipped ?? [])];
  const oldCopies = new Set();
  const unconnected = []; // paid calls no route was found for: a script, a job, or a way in this check can't follow
  // A file can also pay through a client or an address it imports, so files that import one of those are read too.
  const payers = new Set(project.names.filter((n) => mayPay(files.get(n))));
  for (const n of [...payers]) if (/\bexport\b|\bmodule\.exports\b|\bexports\./.test(files.get(n))) for (const g of project.importers(n)) payers.add(g);
  for (const n of [...payers].sort(cmp)) {
    let calls = paidCalls(project, n);
    // A file with hundreds of paid calls is generated, or written to be slow. Say so rather than read on for minutes.
    if (calls.length > MAX_CALLS) { calls = calls.slice(0, MAX_CALLS); skipped.push({ path: n, why: `only its first ${MAX_CALLS} paid calls were checked` }); }
    for (const call of calls) {
      const s = project.s(n);
      let { ways, complete, cut } = reach.ways(n, call.index);
      const kind = reach.kindOf(n);
      const job = s.fnAt(call.index);
      const scheduled = kind === "Cloudflare Worker" && job?.name === "scheduled" && !job.parent;
      if (!ways.length && kind && !scheduled && !MIXED.has(kind)) {
        // No function leads here that this check can follow: answer over the code above the call, as it is written.
        const from = segmentStart(s.bare, call.index);
        ways = [{ entry: { file: n, fn: null, reg: null, wrappers: [], kind, from }, hops: [{ file: n, fn: null, from, to: call.index }] }];
      } else if (!ways.length && !complete && (!kind || MIXED.has(kind))) ways = looseWays(project, reach, browserOnly, n, call.index);
      if (!ways.length && call.tied && call.billed && !scheduled && !inBrowser(n, call) && !isTestPath(n) && !cut && isOldCopy(n, kind)) oldCopies.add(n);
      else if (!ways.length && call.tied && call.billed && !scheduled && !inBrowser(n, call) && !isTestPath(n) && !cut) unconnected.push({ file: n, line: lineAt(n, call.index), provider: call.provider, providerLabel: LABEL[call.provider] ?? call.provider });
      // The search stopped at one of its bounds: a way in may be left, so the call itself is reported as "not sure".
      if (cut && !isTestPath(n)) {
        const from = job?.start ?? 0;
        ways = [...ways, { entry: { file: n, fn: null, reg: null, wrappers: [], kind: kind ?? "Server code", from, cut: true }, hops: [{ file: n, fn: null, from, to: call.index }] }];
      }
      for (const way of ways) {
        const e = way.entry;
        if (isOldCopy(e.file, e.kind) && !project.importers(e.file).some((g) => !isOldCopy(g, reach.kindOf(g)) && !isTestPath(g))) { oldCopies.add(e.file); continue; }
        const { answers, notes, admin, server, own } = ask({ project, reach, call, file: n, way, env });
        const local = e.file === n;
        const at = local ? call.index : e.at ?? way.hops[0].to;
        const x = { file: e.file, line: lineAt(e.file, at), kind: e.kind, provider: call.provider, providerLabel: LABEL[call.provider] ?? call.provider, via: local ? null : n, answers, notes };
        const start = e.fn && !e.fnFile ? e.fn.start : e.at ?? e.from ?? 0;
        if (local && e.fn && way.hops.length > 1) notes.push(`Reached from the handler at line ${lineAt(e.file, e.fn.start)}.`);
        // Reasons to doubt the finding, whatever the answers are.
        const doubts = [];
        if (!call.tied) doubts.push("The provider's address is in this file, but this check couldn't tie it to a request.");
        if (hasSupabase && e.kind === "Server route" && /\bDeno\.serve\s*\(/.test(project.s(e.file).bare) && !/(^|\/)supabase\/functions\/[^/]+\/index\.\w+$/.test(e.file)) doubts.push("Supabase only puts supabase/functions/<name>/index.ts online, so this file may not run anywhere.");
        if (own === "unsure") doubts.push(null);
        const spare = sideFolder(e.file, e.kind);
        if (spare) doubts.push(`This file is in the project's ${spare} folder, so it may not be part of the app you put online.`);
        if (e.kind === TAN_FN && unused(e)) doubts.push("Nothing in the files read uses this server function, so it may not be online.");
        notes.push(...doubts.filter(Boolean));
        const j = own === "yes" ? small("callers-own-key") : !call.billed ? (answers.signIn === "yes" ? null : small("not-billed", answers.signIn === "no")) : judge(answers);
        let rule = j?.rule ?? null, sure = !!j?.sure && !doubts.length;
        if (rule && admin && call.billed && SEVERITIES.indexOf(rule[1]) < SEVERITIES.indexOf("low")) rule = small("admin-no-limit").rule;
        if (rule && server && call.billed && SEVERITIES.indexOf(rule[1]) < SEVERITIES.indexOf("low")) rule = small("server-no-limit").rule;
        // Not billed and signed in, or billed to the caller: nothing here can run up a bill.
        x.status = !rule ? (!call.billed ? "not-billed" : Object.values(answers).includes("unsure") || doubts.length ? "unsure" : "clear") : sure ? "finding" : "unsure";
        const key = `${e.file}:${start}:${call.provider}`;
        const score = !rule ? (x.status === "unsure" ? 900 : 1000) : SEVERITIES.indexOf(rule[1]) * 10 + (sure ? 0 : 5) + Math.max(0, RULES.findIndex(([id]) => id === rule[0])) / 100;
        const had = groups.get(key);
        const places = had?.places ?? new Map();
        const place = local ? x.line : `${x.line}:${n}`;
        if (!places.has(place)) places.set(place, local ? `line ${x.line}` : `line ${x.line} (${shown(n)})`);
        // One endpoint per handler and provider: several calls in the same handler are one way in, and the worst counts.
        if (!had || score < had.score) groups.set(key, { x, rule, sure, score, places, place });
      }
    }
  }

  const endpoints = [];
  const findings = [];
  for (const { x: e, rule, sure, places, place } of groups.values()) {
    endpoints.push(e);
    const others = [...places].filter(([k]) => k !== place).map(([, v]) => v);
    if (others.length) e.notes.push(`The same handler also reaches ${e.providerLabel} from ${others.slice(0, 3).join(", ")}${others.length > 3 ? ` and ${others.length - 3} more places` : ""}.`);
    if (!rule) {
      if (e.status === "unsure") findings.push({ rule: "needs-a-look", severity: "low", sure: false, title: `Not sure: some limits on this ${e.providerLabel} call are in code this check can't see`, endpoint: e, prompt: fixPrompt(e, "needs-a-look") });
      continue;
    }
    const [id, sev, , title] = rule;
    findings.push({ rule: id, severity: sev, sure, title: (sure ? "" : "Not sure: ") + title(e.providerLabel), endpoint: e, prompt: fixPrompt(e, id) });
  }

  // Keys the browser gets.
  for (const f of browserKeys({ project, names, files, isClient: clientFile, lineAt, shown, isTestPath, partial: (opts.skipped ?? []).length > 0 })) findings.push(f);

  const rank = (f) => SEVERITIES.indexOf(f.severity) * 100 + (f.sure ? 0 : 50) + Math.max(0, RULES.findIndex(([id]) => id === f.rule));
  const where = (f) => (f.endpoint ? [f.endpoint.file, f.endpoint.line] : [f.key.file, f.key.line]);
  findings.sort((a, b) => rank(a) - rank(b) || cmp(where(a)[0], where(b)[0]) || where(a)[1] - where(b)[1] || cmp(a.rule, b.rule));
  endpoints.sort((a, b) => cmp(a.file, b.file) || a.line - b.line || cmp(a.provider, b.provider));

  return { endpoints, findings, oldCopies: [...oldCopies].sort(cmp), unconnected, stats: { files: names.length, partial: skipped.length > 0, skipped } };
}

// Paths relative to the checked folder, with / separators.
const TEST_PATH = /(^|\/)(tests?|__tests__|__mocks__|spec|specs|e2e|fixtures?|testdata)\/|\.(test|spec)\.[cm]?[jt]sx?$/i;
export const isTestPath = (file) => TEST_PATH.test(String(file).replace(/\\/g, "/"));

const small = (id, sure = true) => ({ rule: [id, "low", null, SMALL[id]], sure });

// The paid call is in a file no function name leads out of (code at the top of a module, a value built in a way this
// check can't follow): every server file that calls something from it counts as a way in.
function looseWays(project, reach, clientFile, file, index) {
  const out = [];
  for (const g of project.importers(file)) {
    const kind = !clientFile(g) && reach.kindOf(g);
    if (!kind) continue;
    const t = project.s(g);
    for (const local of project.namesFrom(g, file).keys()) for (const m of t.bare.matchAll(new RegExp(String.raw`(?<![\w$.])${local.replace(/\$/g, "\\$")}\s*(?:\.\s*[\w$]+\s*)?\(`, "g"))) {
      const from = segmentStart(t.bare, m.index);
      const s = project.s(file);
      out.push({ entry: { file: g, fn: null, reg: null, wrappers: [], kind, from, at: m.index }, hops: [{ file: g, fn: null, from, to: m.index }, { file, fn: null, from: segmentStart(s.bare, index), to: index }] });
      if (out.length > 40) return out;
    }
  }
  return out;
}
