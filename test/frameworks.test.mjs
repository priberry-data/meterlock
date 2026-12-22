// Frameworks whose routes are found by file name or by a function that wraps the handler.
import { test } from "node:test";
import assert from "node:assert/strict";
import { analyze } from "../src/check/analyze.mjs";

const check = (files) => analyze(new Map(Object.entries(files)));
const one = (r) => { assert.equal(r.endpoints.length, 1, JSON.stringify(r.endpoints.map((e) => [e.file, e.line, e.kind]))); return r.endpoints[0]; };
const ASK = (messages = "messages") => `await openai.chat.completions.create({ model: "gpt-4o", messages: ${messages} })`;
const SDK = `import OpenAI from "openai";\nconst openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });\n`;
const PAGE = `export default function Page() { return <button onClick={() => alert("hi")}>Ask</button>; }\n`;
const openTo = (e) => { assert.equal(e.answers.signIn, "no"); assert.equal(e.answers.rateLimit, "no"); assert.equal(e.answers.openProxy, "yes"); assert.equal(e.status, "finding"); };

// ---------- TanStack Start

const START = `import { createServerFn } from "@tanstack/react-start";\n${SDK}`;
test("TanStack: an open server function in a .tsx route is critical", () => {
  const r = check({ "src/routes/index.tsx": `${START}const ask = createServerFn({ method: "POST" })\n  .validator((d: { messages: any[] }) => d)\n  .handler(async ({ data }) => {\n    const r = ${ASK("data.messages")};\n    return r.choices[0].message;\n  });\n${PAGE}` });
  const e = one(r);
  assert.equal(e.kind, "TanStack server function");
  openTo(e);
  assert.equal(r.findings[0].severity, "critical");
});
test("TanStack: a handler handed over by name, and a call in a helper file, are followed", () => {
  openTo(one(check({ "src/lib/chat.functions.ts": `${START}async function run({ data }: any) { return ${ASK("data.messages")}; }\nexport const ask = createServerFn({ method: "POST" }).handler(run);\n` })));
  const e = one(check({
    "src/lib/ai.server.ts": `${SDK}export async function complete(messages: any[]) { return ${ASK()}; }\n`,
    "src/lib/chat.functions.ts": `import { createServerFn } from "@tanstack/react-start";\nimport { complete } from "@/lib/ai.server";\nexport const ask = createServerFn({ method: "POST" }).handler(async ({ data }) => complete(data.messages));\n`,
  }));
  assert.equal(e.file, "src/lib/chat.functions.ts");
  assert.equal(e.answers.signIn, "no");
});
test("TanStack: sign-in middleware on the function is 'not sure', a check inside is 'yes'", () => {
  const files = {
    "src/integrations/supabase/auth-middleware.ts": `import { createMiddleware } from "@tanstack/react-start";\nexport const requireSupabaseAuth = createMiddleware({ type: "function" }).server(async ({ next }) => { const { data } = await supabase.auth.getClaims(token); if (!data) throw new Error("Unauthorized"); return next({ context: { userId: data.claims.sub } }); });\n`,
    "src/lib/chat.functions.ts": `${START}import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";\nexport const ask = createServerFn({ method: "POST" })\n  .middleware([requireSupabaseAuth])\n  .handler(async ({ data }) => ${ASK("data.messages")});\n`,
  };
  const e = one(check(files));
  assert.equal(e.answers.signIn, "unsure");
  assert.ok(e.notes.some((n) => /requireSupabaseAuth/.test(n)), e.notes.join("\n"));
  const inside = one(check({ "src/lib/chat.functions.ts": `${START}export const ask = createServerFn({ method: "POST" }).handler(async ({ data }) => { const session = await auth.api.getSession({ headers: getHeaders() }); if (!session) throw new Error("Unauthorized"); return ${ASK("data.messages")}; });\n` }));
  assert.equal(inside.answers.signIn, "yes");
});
test("TanStack: server routes, in the current and the older form", () => {
  const body = `async ({ request }) => { const { messages } = await request.json(); const r = ${ASK()}; return Response.json(r); }`;
  for (const [file, code] of [
    ["src/routes/api/chat.ts", `export const Route = createFileRoute("/api/chat")({ server: { handlers: { POST: ${body} } } });`],
    ["src/routes/api/chat.tsx", `export const Route = createFileRoute("/api/chat")({ server: { handlers: { POST: ${body} } }, component: () => <p>hi</p> });`],
    ["src/routes/api/chat.ts", `export const Route = createFileRoute("/api/chat")({ server: { handlers: { async POST({ request }) { const { messages } = await request.json(); return Response.json(${ASK()}); } } } });`],
    ["src/routes/api/chat.ts", `export const APIRoute = createAPIFileRoute("/api/chat")({ POST: ${body} });`],
    ["src/routes/api/chat.ts", `export const ServerRoute = createServerFileRoute("/api/chat").methods({ POST: ${body} });`],
    ["src/routes/api/chat.ts", `export const Route = createFileRoute("/api/chat")({ server: { handlers: ({ createHandlers }) => createHandlers({ POST: { handler: ${body} } }) } });`],
  ]) {
    const e = one(check({ [file]: `import { createFileRoute } from "@tanstack/react-router";\n${SDK}${code}\n` }));
    assert.equal(e.kind, "TanStack server route", code);
    openTo(e);
  }
  const guarded = one(check({ "src/routes/api/chat.ts": `import { createFileRoute } from "@tanstack/react-router";\nimport { authMiddleware } from "@/auth";\n${SDK}export const Route = createFileRoute("/api/chat")({ server: { middleware: [authMiddleware], handlers: { POST: ${body} } } });\n` }));
  assert.equal(guarded.answers.signIn, "unsure");
});
test("TanStack: a page's own browser code isn't a route", () => {
  const r = check({ "src/routes/index.tsx": `import { createServerFn } from "@tanstack/react-start";\nconst hello = createServerFn().handler(async () => "hi");\nexport default function Page() { const go = async () => { await fetch("https://api.openai.com/v1/chat/completions", { method: "POST", headers: { Authorization: \`Bearer \${userKey}\` }, body: "{}" }); }; return <button onClick={go}>x</button>; }\n` });
  assert.equal(r.endpoints.length, 0);
});

// ---------- Remix and React Router

const VITE = { "vite.config.ts": `import { reactRouter } from "@react-router/dev/vite";\nexport default { plugins: [reactRouter()] };\n` };
test("Remix and React Router: an open action in a .tsx route is critical", () => {
  const code = `${SDK}export async function action({ request }) {\n  const { messages } = await request.json();\n  return ${ASK()};\n}\n${PAGE}`;
  const e = one(check({ ...VITE, "app/routes/chat.tsx": code }));
  assert.equal(e.kind, "Remix or React Router route");
  openTo(e);
  openTo(one(check({ "app/routes/chat.tsx": `import { json } from "@remix-run/node";\n${code}` })));
  openTo(one(check({ ...VITE, "app/routes/api.chat.ts": `${SDK}export const loader = async ({ request }) => { const body = await request.json(); return ${ASK("body.messages")}; };\n` })));
});
test("Remix: a sign-in helper is 'not sure', and an app with no server isn't checked as one", () => {
  const e = one(check({ ...VITE, "app/routes/chat.tsx": `import { requireUserId } from "~/session.server";\n${SDK}export async function action({ request }) { const userId = await requireUserId(request); const { messages } = await request.json(); return ${ASK()}; }\n${PAGE}` }));
  assert.equal(e.answers.signIn, "unsure");
  const spa = check({ "src/routes/chat.tsx": `import { useLoaderData } from "react-router-dom";\n${SDK}export async function loader() { return ${ASK("[]")}; }\n${PAGE}` });
  assert.equal(spa.endpoints.length, 0);
});
test("React Router: middleware set on a route above makes sign-in 'not sure'", () => {
  const e = one(check({ ...VITE, "app/root.tsx": `import { authMiddleware } from "./auth";\nexport const middleware = [authMiddleware];\n${PAGE}`, "app/routes/chat.tsx": `${SDK}export async function action({ request }) { const { messages } = await request.json(); return ${ASK()}; }\n${PAGE}` }));
  assert.equal(e.answers.signIn, "unsure");
});

// ---------- SvelteKit

test("SvelteKit: endpoints, form actions and page loads are routes", () => {
  const post = one(check({ "src/routes/api/chat/+server.ts": `${SDK}export const POST = async ({ request }) => { const { messages } = await request.json(); return Response.json(${ASK()}); };\n` }));
  assert.equal(post.kind, "SvelteKit route");
  openTo(post);
  openTo(one(check({ "src/routes/archive/+page.server.ts": `${SDK}export const actions = { default: async ({ request }) => { const formData = await request.formData(); const messages = formData.get("messages"); return ${ASK()}; } } satisfies Actions;\n` })));
  assert.equal(one(check({ "src/routes/+page.server.ts": `${SDK}export async function load() { return { a: ${ASK("[]")} }; }\n` })).answers.signIn, "no");
});
test("SvelteKit: $lib helpers are followed; locals and hooks make sign-in 'not sure'", () => {
  const lib = { "src/lib/server/ai.ts": `${SDK}export const complete = async (messages) => ${ASK()};\n` };
  const route = (check_) => ({ ...lib, "src/routes/api/chat/+server.ts": `import { error } from "@sveltejs/kit";\nimport { complete } from "$lib/server/ai";\nexport async function POST({ request, locals }) { ${check_} const { messages } = await request.json(); return Response.json(await complete(messages)); }\n` });
  assert.equal(one(check(route(""))).answers.signIn, "no");
  assert.equal(one(check(route(`if (!locals.user) error(401, "no");`))).answers.signIn, "unsure");
  assert.equal(one(check({ ...route(""), "src/hooks.server.ts": `export const handle = async ({ event, resolve }) => { if (!event.locals.user) return new Response("Unauthorized", { status: 401 }); return resolve(event); };\n` })).answers.signIn, "unsure");
  assert.equal(one(check({ ...route(""), "src/hooks.server.ts": `export const handle = async ({ event, resolve }) => resolve(event, { transformPageChunk: ({ html }) => html });\n` })).answers.signIn, "no");
});

// ---------- Nuxt

const NUXT = { "nuxt.config.ts": "export default defineNuxtConfig({});\n" };
test("Nuxt: server/api handlers are routes, and server/utils is followed without an import", () => {
  const e = one(check({ ...NUXT, "server/api/chat.post.ts": `${SDK}export default defineEventHandler(async (event) => { const { messages } = await readBody(event); return ${ASK()}; });\n` }));
  assert.equal(e.kind, "Nuxt server route");
  openTo(e);
  const via = one(check({ ...NUXT, "server/utils/ai.ts": `${SDK}export const complete = async (messages) => ${ASK()};\n`, "server/api/chat.post.ts": `export default defineEventHandler(async (event) => { const { messages } = await readBody(event); return complete(messages); });\n` }));
  assert.equal(via.file, "server/api/chat.post.ts");
  assert.equal(via.answers.signIn, "no");
});
test("Nuxt: requireUserSession is sign-in; a helper of your own and server/middleware are 'not sure'", () => {
  const route = (c) => ({ ...NUXT, "server/api/chat.post.ts": `${SDK}export default defineEventHandler(async (event) => { ${c} const { messages } = await readBody(event); return ${ASK()}; });\n` });
  assert.equal(one(check(route("await requireUserSession(event);"))).answers.signIn, "yes");
  assert.equal(one(check({ ...route("await requireMember(event);"), "server/utils/member.ts": "export async function requireMember(event) { return lookup(event); }\n" })).answers.signIn, "unsure");
  assert.equal(one(check({ ...route(""), "server/middleware/auth.ts": `export default defineEventHandler((event) => { if (!event.context.user) throw createError({ statusCode: 401 }); });\n` })).answers.signIn, "unsure");
  assert.equal(one(check({ ...NUXT, "server/api/chat.post.ts": `import { auth } from "~/server/lib/auth";\n${SDK}export default defineEventHandler({ onRequest: [auth], handler: async (event) => { const { messages } = await readBody(event); return ${ASK()}; } });\n` })).answers.signIn, "unsure");
});

// ---------- Never silent

test("a paid call in a page the server renders is listed, not left out", () => {
  const r = check({ "app/summary/page.tsx": `${SDK}export default async function Page() { const r = ${ASK("[]")}; return <p>{r.choices[0].message.content}</p>; }\n` });
  assert.equal(r.endpoints.length, 0);
  assert.deepEqual(r.unconnected.map((u) => [u.file, u.provider]), [["app/summary/page.tsx", "openai"]]);
});

// ---------- Libraries

test("TanStack AI: chat() with an adapter is a paid call, named after the adapter", () => {
  const e = one(check({ "src/routes/api/chat.ts": `import { createFileRoute } from "@tanstack/react-router";\nimport { chat, toServerSentEventsResponse } from "@tanstack/ai";\nimport { anthropicText } from "@tanstack/ai-anthropic";\nexport const Route = createFileRoute("/api/chat")({ server: { handlers: { POST: async ({ request }) => { const { messages } = await request.json(); const stream = chat({ adapter: anthropicText("claude-sonnet"), messages }); return toServerSentEventsResponse(stream); } } } });\n` }));
  assert.equal(e.provider, "anthropic");
  openTo(e);
  const other = check({ "app/api/chat/route.ts": `import { chat } from "./mine";\nexport async function POST(req) { return chat({ messages: await req.json() }); }\n`, "app/api/chat/mine.ts": `import type { AnyTextAdapter } from "@tanstack/ai";\nexport const chat = (x) => x;\n` });
  assert.equal(other.endpoints.length, 0);
});
test("Workers AI: env.AI.run() is a paid call", () => {
  const e = one(check({ "src/index.ts": `export default { async fetch(request, env) { const { messages } = await request.json(); const r = await env.AI.run("@cf/meta/llama-3.1-8b-instruct", { messages }); return Response.json(r); } };\n` }));
  assert.equal(e.provider, "workers-ai");
  openTo(e);
  assert.equal(check({ "src/index.ts": `export default { async fetch(request, env) { await env.DB.prepare("x").run(); return new Response("ok"); } };\n` }).endpoints.length, 0);
});

// ---------- Names

test("generate...() and moderate...() aren't request limits; checkRate() and rate_limit() may be", () => {
  const rate = (name) => one(check({ "app/api/chat/route.ts": `import { ${name} } from "@acme/kit";\n${SDK}export async function POST(req) { const id = ${name}(); const { messages } = await req.json(); return Response.json(${ASK()}); }\n` })).answers.rateLimit;
  for (const n of ["generateId", "moderateText", "iterate"]) assert.equal(rate(n), "no", n);
  for (const n of ["checkRate", "rateLimit", "ratelimit", "rate_limit", "RATE_CHECK", "assertWithinRate", "throttle", "checkQuota"]) assert.equal(rate(n), "unsure", n);
});
test("a model checked against a MODELS list isn't the caller's free choice", () => {
  const e = one(check({ "app/api/chat/route.ts": `${SDK}const MODELS = [{ value: "a" }];\nexport async function POST(req) { const { model, question } = await req.json(); if (!MODELS.some((m) => m.value === model)) return new Response("no", { status: 400 }); return Response.json(await openai.chat.completions.create({ model, messages: [{ role: "system", content: "You answer questions about our shop." }, { role: "user", content: question }] })); }\n` }));
  assert.equal(e.answers.openProxy, "no");
});

test("hostile: long inputs in the new route files finish quickly", () => {
  const n = 20_000, pay = `${SDK}openai.chat.completions.create({});\n`;
  const t = Date.now();
  for (const [name, text] of [
    ["app/routes/a.tsx", `import "@remix-run/node";\n${pay}${"export { a, ".repeat(n)}`],
    ["src/routes/a.tsx", `${pay}createFileRoute(${"({ server: { handlers: { ".repeat(3000)}`],
    ["src/lib/a.ts", `${pay}createServerFn()${".middleware([a])".repeat(5000)}.handler(async ({ data }) => { openai.chat.completions.create({ messages: data }) })`],
    ["src/lib/b.ts", `${pay}createServerFn().handler(async ({ ${"a, ".repeat(n)} }) => openai.chat.completions.create({}))`],
    ["src/hooks.server.ts", `export const handle = 1; ${"sequence(".repeat(n)}`],
    ["src/routes/x/+server.ts", `${pay}export const POST = async () => openai.chat.completions.create({});`],
    ["src/w.ts", `${"env.AI.".repeat(n)}${"env ".repeat(n)}`],
  ]) check({ [name]: text, ...(name.includes("hooks") ? { "src/routes/x/+server.ts": `${pay}export const POST = async () => openai.chat.completions.create({});` } : {}) });
  assert.ok(Date.now() - t < 8000, `${Date.now() - t}ms`);
});

// ---------- Middleware that has nothing to do with it

const ACTION = `${SDK}export async function action({ request }) { const { messages } = await request.json(); return Response.json(${ASK()}); }\n`;
const RR = { "react-router.config.ts": `import type { Config } from "@react-router/dev/config";\nexport default {} satisfies Config;\n` };
const LOG = `async ({ request }, next) => { console.log(request.url); return next(); }`;
const DENIES = `async ({ request, context }, next) => { if (!context.get(who)) throw new Response("no", { status: 401 }); return next(); }`;
const at = (r, file) => r.endpoints.find((e) => e.file === file);
test("React Router: middleware on another route, or that only logs, doesn't hide an open action", () => {
  openTo(at(check({ ...RR, "app/routes/chat.tsx": ACTION, "app/routes/admin.tsx": `export const middleware = [${DENIES}];\n` }), "app/routes/chat.tsx"));
  openTo(at(check({ ...RR, "app/routes/chat.tsx": ACTION, "app/root.tsx": `export const middleware = [${LOG}];\n` }), "app/routes/chat.tsx"));
  for (const above of ["app/root.tsx", "app/routes/_app.tsx"]) assert.equal(at(check({ ...RR, "app/routes/_app.chat.tsx": ACTION, [above]: `export const middleware = [${DENIES}];\n` }), "app/routes/_app.chat.tsx").answers.signIn, "unsure", above);
  // Imported, and routes placed by a config file.
  assert.equal(at(check({ ...RR, "app/routes/chat.tsx": ACTION, "app/root.tsx": `import { gate } from "./mw";\nexport const middleware = [gate];\n`, "app/mw.ts": `export const gate = ${DENIES};\n` }), "app/routes/chat.tsx").answers.signIn, "unsure");
  assert.equal(at(check({ ...RR, "app/routes.ts": `import { layout, route } from "@react-router/dev/routes";\nexport default [layout("./shell.tsx", [route("chat", "./chat.tsx")])];\n`, "app/chat.tsx": ACTION, "app/shell.tsx": `export const middleware = [${DENIES}];\n` }), "app/chat.tsx").answers.signIn, "unsure");
});
test("TanStack: app-wide middleware that refuses nobody doesn't hide an open route", () => {
  const route = `import { createFileRoute } from "@tanstack/react-router";\n${SDK}export const Route = createFileRoute("/api/chat")({ server: { handlers: { POST: async ({ request }) => { const { messages } = await request.json(); return Response.json(${ASK()}); } } } });\n`;
  const start = (body) => `import { createMiddleware, createStart } from "@tanstack/react-start";\nconst m = createMiddleware().server(async ({ next, request }) => { ${body} return next(); });\nexport const startInstance = createStart(() => ({ requestMiddleware: [m] }));\n`;
  openTo(one(check({ "src/routes/api/chat.ts": route, "src/start.ts": start("console.log(request.url);") })));
  assert.equal(one(check({ "src/routes/api/chat.ts": route, "src/start.ts": start(`if (!(await who(request))) throw new Response("no", { status: 401 });`) })).answers.signIn, "unsure");
  assert.equal(one(check({ "src/routes/api/chat.ts": route, "src/start.ts": `import { authMiddleware } from "@acme/auth";\nexport const startInstance = createStart(() => ({ requestMiddleware: [authMiddleware] }));\n` })).answers.signIn, "unsure");
});
test("Workers AI has no key, so the finding doesn't speak of one", () => {
  const r = check({ "src/index.ts": `export default { async fetch(request, env) { const { messages } = await request.json(); return Response.json(await env.AI.run("@cf/meta/llama", { messages })); } };\n` });
  assert.match(r.findings[0].title, /your Cloudflare Workers AI account/);
});
