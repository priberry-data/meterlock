// One test (or more) for each flaw the December 2026 launch study found, F1 to F20. Each has a control: a call of the
// same shape that really is open, which must still be reported. All code here is made up, and every key is FAKE.
import { test } from "node:test";
import assert from "node:assert/strict";
import { analyze } from "../src/check/analyze.mjs";
import { toText } from "../src/check/report.mjs";

const run = (files) => analyze(new Map(Object.entries(files)));
const one = (files) => {
  const r = run(files);
  assert.equal(r.endpoints.length, 1, JSON.stringify(r.endpoints.map((e) => [e.file, e.line, e.provider])));
  return { ...r.endpoints[0], finding: r.findings.find((f) => f.endpoint), all: r };
};
const isOpen = (e) => { // a sure critical: anyone can call it, with no limit
  assert.equal(e.answers.signIn, "no");
  assert.equal(e.answers.rateLimit, "no");
  assert.equal(e.finding?.severity, "critical");
  assert.equal(e.finding.sure, true);
};
const notSureOpen = (e) => { assert.equal(e.finding?.severity, "critical"); assert.equal(e.finding.sure, false); assert.notEqual(e.status, "clear"); };
const lineOf = (text, part) => text.slice(0, text.indexOf(part)).split("\n").length;

const EDGE = "supabase/functions/recipe/index.ts";
const ROUTE = "app/api/recipe/route.ts";
const OPENAI = `fetch("https://api.openai.com/v1/chat/completions", { method: "POST", headers: { Authorization: \`Bearer \${process.env.OPENAI_API_KEY}\` }, body: JSON.stringify({ model: "gpt-4o-mini", messages: [{ role: "system", content: "Suggest one recipe." }, { role: "user", content: String(dish) }] }) })`;
const DENY = `return new Response("Sign in", { status: 401 });`;
const next = (before, call = OPENAI, head = "") => `${head}\nexport async function POST(req: Request) {\n  const { dish } = await req.json();\n${before}\n  const r = await ${call};\n  return Response.json(await r.json());\n}\n`;

// ---------- F1, F2: who writes the request

test("F1: the provider's reply isn't the caller's input", () => {
  const code = (model) => `const SYSTEM_PROMPT = "You name houseplants.";\nDeno.serve(async (req) => {\n  const { messages, model } = await req.json();\n  const response = await fetch("https://api.anthropic.com/v1/messages", { method: "POST", body: JSON.stringify({ model: ${model}, max_tokens: 300, system: SYSTEM_PROMPT, messages }) });\n  const result = await response.json();\n  return new Response(JSON.stringify({ text: result.content, model: result.model }));\n});\n`;
  const e = one({ [EDGE]: code(`"claude-haiku-4-5"`) });
  assert.ok(!e.notes.includes("The caller picks the model."));
  assert.equal(e.answers.openProxy, "no");
  isOpen(e);
  const c = one({ [EDGE]: code("model") });
  assert.ok(c.notes.includes("The caller picks the model."));
  assert.equal(c.finding.rule, "open-proxy-no-limit");
});

test("F1: a request object with another name, and a payload built above the call, are still the caller's", () => {
  const e = one({ [ROUTE]: `import OpenAI from "openai";\nconst ai = new OpenAI();\nexport async function POST(incoming) {\n  const body = await incoming.json();\n  const payload = { model: body.model, messages: body.messages };\n  payload.temperature = 1;\n  return Response.json(await ai.chat.completions.create(payload));\n}\n` });
  assert.ok(e.notes.includes("The caller picks the model."));
  assert.equal(e.finding.rule, "open-proxy-no-limit");
});

test("F2: a caller's field inside a prompt the server wrote isn't 'the caller writes the whole prompt'", () => {
  const code = (content) => `import OpenAI from "openai";\nconst ai = new OpenAI();\nexport async function POST(req) {\n  const body = await req.json();\n  const { prompt, tone } = body;\n  const poemPrompt = \`You are a patient poetry teacher. Write a short poem about \${prompt} in a \${tone} tone.\`;\n  const r = await ai.chat.completions.create({ model: "gpt-4o-mini", messages: [{ role: "user", content: ${content} }] });\n  return Response.json(r);\n}\n`;
  const e = one({ [ROUTE]: code("poemPrompt") });
  assert.equal(e.answers.openProxy, "no");
  isOpen(e);
  for (const c of ["prompt", "`${prompt}`", "prompt.trim()"]) {
    const x = one({ [ROUTE]: code(c) });
    assert.equal(x.answers.openProxy, "yes", c);
    assert.equal(x.finding.rule, "open-proxy-no-limit", c);
  }
});

// ---------- F4: proxy.ts

test("F4: proxy.ts (Next.js 16) is read like middleware.ts", () => {
  const PROXY = (matcher) => `export async function proxy(request) { return check(request); }\nexport const config = { matcher: ${matcher} };\n`;
  notSureOpen(one({ [ROUTE]: next(""), "proxy.ts": PROXY(`["/api/:path*"]`) }));
  notSureOpen(one({ [ROUTE]: next(""), "src/proxy.ts": PROXY(`["/((?!_next/static|favicon.ico).*)"]`) }));
  isOpen(one({ [ROUTE]: next("") }));
  isOpen(one({ [ROUTE]: next(""), "proxy.ts": PROXY(`["/dashboard/:path*"]`) }));
  isOpen(one({ [ROUTE]: next(""), "proxy.ts": PROXY(`["/((?!api|_next/static).*)"]`) }));
  // A file that only shares the name.
  isOpen(one({ [ROUTE]: next(""), "proxy.ts": "export const target = 1;\n" }));
});

test("F4: middleware is 'not sure' for a server action only when it covers every page", () => {
  const ACTION = `"use server";\nimport { generateText } from "ai";\nimport { openai } from "@ai-sdk/openai";\nexport async function suggest(dish) {\n  return generateText({ model: openai("gpt-4o-mini"), system: "Suggest a recipe.", prompt: dish });\n}\n`;
  const mw = (m) => `export async function middleware(request) { return check(request); }\nexport const config = { matcher: ${m} };\n`;
  notSureOpen(one({ "app/actions.ts": ACTION, "middleware.ts": mw(`["/((?!_next/static|_next/image|favicon.ico).*)"]`) }));
  isOpen(one({ "app/actions.ts": ACTION, "middleware.ts": mw(`["/account/:path*"]`) }));
  isOpen(one({ "app/actions.ts": ACTION, "middleware.ts": mw(`["/((?!_next/static|welcome).*)"]`) }));
});

// ---------- F5, F8: helpers and address constants in the same file

const helperFile = (guard, extra = "") => `const GATEWAY = "https://ai.gateway.lovable.dev/v1/chat/completions";\n\nasync function askModel(messages) {\n  const res = await fetch(GATEWAY, { method: "POST", headers: { Authorization: \`Bearer \${Deno.env.get("LOVABLE_API_KEY")}\` }, body: JSON.stringify({ model: "google/gemini-2.5-flash", messages: [{ role: "system", content: "Plan a garden." }, ...messages] }) });\n  return res.json();\n}\n${extra}\nDeno.serve(async (req) => {\n  try {\n${guard}\n    const { messages } = await req.json();\n    return Response.json(await askModel(messages));\n  } catch (e) {\n    return new Response("Sign in", { status: 401 });\n  }\n});\n`;
const USER = `    const { data: { user }, error } = await supabase.auth.getUser(token);\n    if (error || !user) throw new Error("Sign in first");`;

test("F5: a sign-in check in the handler counts for a paid call in a helper above it", () => {
  const e = one({ [EDGE]: helperFile(USER) });
  assert.equal(e.answers.signIn, "yes");
  assert.notEqual(e.finding.severity, "critical");
  isOpen(one({ [EDGE]: helperFile("") }));
});

test("F5: each handler that calls the helper gets its own answer", () => {
  const r = run({ "server/index.js": `import express from "express";\nconst app = express();\nasync function ask(dish) { return ${OPENAI}; }\napp.post("/mine", async (req, res) => {\n  const s = await getServerSession();\n  if (!s) return res.status(401).end();\n  res.json(await ask(req.body.dish));\n});\napp.post("/open", async (req, res) => {\n  res.json(await ask(req.body.dish));\n});\n` });
  assert.deepEqual(r.endpoints.map((e) => e.answers.signIn).sort(), ["no", "yes"]);
  assert.equal(r.findings.filter((f) => f.severity === "critical" && f.sure).length, 1);
});

test("F5: a check that doesn't always run, or doesn't stop anything, isn't sign-in", () => {
  const open = [
    `    const { data: { user } } = await supabase.auth.getUser(token);\n    if (user) { console.log(user.id); }\n    if (!req.body) return new Response("Empty", { status: 400 });`,
    `    if (req.headers.get("x-mode") === "private") {\n${USER}\n    }`,
    `    try {\n${USER}\n    } catch (e) { console.log("guest"); }`,
    `    const { data } = await supabase.auth.getUser(token);\n    if (!data) throw new Error("Sign in first");`,
    `    const { data: { user }, error } = await supabase.auth.getUser(token);\n    if (!user && req.headers.get("x-guest") !== "1") throw new Error("Sign in first");`,
  ];
  for (const g of open) {
    const e = one({ [EDGE]: helperFile(g) });
    assert.notEqual(e.answers.signIn, "yes", g);
    assert.equal(e.finding.severity, "critical", g);
  }
  // Defined, never called.
  isOpen(one({ [EDGE]: helperFile("", `async function unused(token) {\n${USER}\n}\n`) }));
  // Two cases of one switch: the first case's check doesn't cover the second.
  const sw = one({ [ROUTE]: next(`  switch (dish.kind) {\n    case "a": {\n      const s = await getServerSession();\n      if (!s) ${DENY}\n      break;\n    }\n    default:\n  }`) });
  assert.notEqual(sw.answers.signIn, "yes");
});

test("F5: a local helper that only looks the user up counts when the handler acts on it", () => {
  const who = `async function whoIs(token) {\n  const { data: { user } } = await supabase.auth.getUser(token);\n  if (!user) return null;\n  return user;\n}\n`;
  assert.equal(one({ [EDGE]: helperFile(`    const me = await whoIs(token);\n    if (!me) return new Response("Sign in", { status: 401 });`, who) }).answers.signIn, "yes");
  assert.notEqual(one({ [EDGE]: helperFile(`    const me = await whoIs(token);\n    console.log(me?.id);`, who) }).answers.signIn, "yes");
});

test("F8: the finding points at the request, not at the constant holding the address", () => {
  const code = helperFile("");
  const e = one({ [EDGE]: code });
  assert.equal(e.line, lineOf(code, "await fetch(GATEWAY"));
  assert.ok(e.notes.some((n) => n === `Reached from the handler at line ${lineOf(code, "async (req)")}.`));
});

test("F8: an address only listed in a config is 'not sure'; one kept in another file is followed to its request", () => {
  const list = `const PROVIDERS = [{ id: "openai", docs: "https://api.openai.com/v1" }];\nexport async function GET() {\n  await fetch("https://status.internal.test/ping");\n  return Response.json(PROVIDERS);\n}\n`;
  const e = one({ "app/api/providers/route.ts": list });
  assert.equal(e.finding.sure, false);
  assert.ok(e.notes.some((n) => /couldn't tie it to a request/.test(n)));
  const used = one({ "lib/addresses.ts": `export const CHAT_URL = "https://api.openai.com/v1/chat/completions";\n`, [ROUTE]: next("", OPENAI.replace(`"https://api.openai.com/v1/chat/completions"`, "CHAT_URL"), `import { CHAT_URL } from "@/lib/addresses";`) });
  isOpen(used);
  assert.equal(used.file, ROUTE);
});

// ---------- F6: old copies

test("F6: archived and backup copies are listed as not checked, not reported as live", () => {
  const live = helperFile("");
  const r = run({ [EDGE]: live, "supabase/functions_archive/2026-01/recipe/index.ts": live, "archive/recipe.ts": live, "recipe-backup.ts": live });
  assert.deepEqual(r.endpoints.map((e) => e.file), [EDGE]);
  assert.deepEqual(r.oldCopies, ["archive/recipe.ts", "recipe-backup.ts", "supabase/functions_archive/2026-01/recipe/index.ts"]);
  assert.match(toText(r, "x"), /Old copies, not checked \(3\)/);
});

test("F6: a live route whose own name says archive or backup is still reported", () => {
  for (const f of ["app/api/archive/route.ts", "app/api/backup/old/route.ts", "src/app/api/old/route.ts"]) isOpen(one({ [f]: next("") }));
  for (const f of ["supabase/functions/chat-backup/index.ts", "supabase/functions/archive/index.ts"]) isOpen(one({ [f]: helperFile("") }));
  isOpen(one({ "api/chat-backup.ts": `export default async function handler(req, res) { const dish = req.body.dish; res.json(await ${OPENAI}); }\n` }));
  // A folder called old that the running server loads.
  const r = run({ "server/index.js": `import express from "express";\nimport ai from "../old/ai.js";\nconst app = express();\napp.use("/ai", ai);\napp.listen(1);\n`, "old/ai.js": `import express from "express";\nconst router = express.Router();\nrouter.post("/x", async (req, res) => { const dish = req.body.dish; res.json(await ${OPENAI}); });\nexport default router;\n` });
  assert.equal(r.findings[0].severity, "critical");
  assert.equal(r.findings[0].sure, true);
});

test("F6: a Deno server outside supabase/functions, in a Supabase project, is 'not sure'", () => {
  notSureOpen(one({ "supabase/config.toml": "", "tools/recipe.ts": helperFile("") }));
  isOpen(one({ "tools/recipe.ts": helperFile("") }));
});

// ---------- F7: the provider

test("F8: a server file that mentions the browser is still a server", () => {
  isOpen(one({ "src/server.ts": `import express from "express";\nconst app = express();\nconst page = "<script>window.x = 1</script>"; const w = window.name;\napp.post("/x", async (req, res) => { const dish = req.body.dish; res.json(await ${OPENAI}); });\napp.listen(1);\n` }));
});

test("F7: with two AI SDK providers imported, the one the call uses is named", () => {
  const code = (model, more = "") => `import { generateText } from "ai";\nimport { openai } from "@ai-sdk/openai";\nimport { mistral } from "@ai-sdk/mistral";\nimport { createOpenAI } from "@ai-sdk/openai";\n${more}\nexport async function POST(req) {\n  const { dish } = await req.json();\n  return Response.json(await generateText({ model: ${model}, system: "Suggest a recipe.", prompt: dish }));\n}\n`;
  assert.equal(one({ [ROUTE]: code(`mistral("mistral-small-latest")`) }).provider, "mistral");
  assert.equal(one({ [ROUTE]: code(`openai("gpt-4o-mini")`) }).provider, "openai");
  assert.equal(one({ [ROUTE]: code("chosen", `const chosen = mistral("mistral-small-latest");`) }).provider, "mistral");
  assert.equal(one({ [ROUTE]: code(`"openai/gpt-4o-mini"`) }).provider, "vercel-gateway");
  assert.equal(one({ [ROUTE]: code(`gate("google/gemini-2.5-flash")`, `const gate = createOpenAI({ baseURL: "https://ai.gateway.lovable.dev/v1" });`) }).provider, "lovable");
  isOpen(one({ [ROUTE]: code(`mistral("mistral-small-latest")`) }));
});

// ---------- F9: requests that aren't billed

test("F9: listing, reading or deleting ElevenLabs agents isn't a bill problem; speech still is", () => {
  const code = (url, method = "GET") => `export async function POST(req) {\n  const { id, text } = await req.json();\n  const r = await fetch(${url}, { method: "${method}", headers: { "xi-api-key": process.env.ELEVENLABS_API_KEY } });\n  return Response.json(await r.json());\n}\n`;
  for (const [u, m] of [[`"https://api.elevenlabs.io/v1/convai/agents"`], ["`https://api.elevenlabs.io/v1/convai/agents/${id}`", "DELETE"], [`"https://api.openai.com/v1/models"`], [`"https://api.elevenlabs.io/v1/voices?page=1"`]]) {
    const e = one({ [ROUTE]: code(u, m) });
    assert.equal(e.finding.rule, "not-billed", u);
    assert.equal(e.finding.severity, "low", u);
    assert.notEqual(e.status, "clear");
  }
  for (const u of ["`https://api.elevenlabs.io/v1/text-to-speech/${id}`", "`https://api.elevenlabs.io/v1/convai/agents/${id}/simulate-conversation`", "`https://api.elevenlabs.io/v1/${id}`", "`https://api.elevenlabs.io/v1/convai/conversation/get-signed-url?agent_id=${id}`", `"https://api.elevenlabs.io/v1/something-new"`]) isOpen(one({ [ROUTE]: code(u, "POST") }));
});

test("F9: a route that makes both kinds of request is judged on the billed one; a base address alone counts as billed", () => {
  const both = `const BASE = "https://api.openai.com/v1";\nexport async function POST(req) {\n  const { dish } = await req.json();\n  await fetch(\`\${BASE}/models\`);\n  const r = await fetch(\`\${BASE}/chat/completions\`, { method: "POST", body: JSON.stringify({ model: "gpt-4o-mini", input: dish }) });\n  return Response.json(await r.json());\n}\n`;
  const e = one({ [ROUTE]: both });
  isOpen(e);
  assert.equal(e.line, lineOf(both, "fetch(`${BASE}/chat"));
  assert.equal(one({ [ROUTE]: both.replace(/ {2}const r = [^\n]+/, "  const r = await fetch(`${BASE}/models`);") }).finding.rule, "not-billed");
  isOpen(one({ [ROUTE]: both.replace("await fetch(`${BASE}/models`);", "await fetch(BASE + path);").replace(/ {2}const r = [^\n]+/, "  const r = new Response();") }));
});

// ---------- F10: a sign-in helper whose name doesn't say so

test("F10: an imported helper whose answer leads to a 401 makes sign-in 'not sure'", () => {
  const head = `import { getCurrentGardener } from "@/lib/people/gardenerAuth";`;
  const e = one({ [ROUTE]: next(`  const currentGardener = await getCurrentGardener();\n  if (!currentGardener) return Response.json({ error: "Gardener authentication required" }, { status: 401 });`, OPENAI, head) });
  assert.equal(e.answers.signIn, "unsure");
  notSureOpen(e);
  const redirects = one({ [ROUTE]: next(`  const g = await loadGardener();\n  if (!g) redirect("/login");`, OPENAI, `import { loadGardener } from "@/lib/gardeners";`) });
  assert.equal(redirects.answers.signIn, "unsure");
  // Looked up in the handler itself.
  assert.equal(one({ [ROUTE]: next(`  const row = await db.visits.findUnique({ where: { id: cookieId } });\n  if (!row) return new Response("No", { status: 403 });`) }).answers.signIn, "unsure");
});

test("F10: a 400 after a validator, or a 401 for a header that is only missing, isn't sign-in", () => {
  isOpen(one({ [ROUTE]: next(`  const ok = await checkDish(dish);\n  if (!ok) return new Response("Bad dish", { status: 400 });`, OPENAI, `import { checkDish } from "@/lib/dishes";`) }));
  isOpen(one({ [ROUTE]: next(`  const h = req.headers.get("authorization");\n  if (!h) ${DENY}`) }));
  isOpen(one({ [ROUTE]: next(`  if (!req.headers.get("authorization")?.startsWith("Bearer ")) ${DENY}`) }));
  isOpen(one({ [ROUTE]: next(`  const key = process.env.OPENAI_API_KEY;\n  if (!key) return new Response("No key", { status: 401 });`) }));
  // Tested after the paid call.
  isOpen(one({ [ROUTE]: next("", OPENAI, `import { loadGardener } from "@/lib/gardeners";`).replace("return Response.json(await r.json());", `const g = await loadGardener();\n  if (!g) ${DENY}\n  return Response.json(await r.json());`) }));
});

// ---------- F11 to F13: Express, Nest and Fastify apps in several files

const CONTROLLER = `import OpenAI from "openai";\nconst client = new OpenAI();\nexport const suggest = async (req, res) => {\n  const r = await client.chat.completions.create({ model: "gpt-4o-mini", messages: [{ role: "system", content: "Suggest a recipe." }, { role: "user", content: String(req.body.dish) }] });\n  res.json(r);\n};\nexport const about = (req, res) => res.json({ ok: true });\n`;
const ROUTES = (mids = "", handler = "suggest") => `import express from "express";\nimport { suggest, about } from "../controllers/recipes.js";\nimport { requireMember } from "../middleware/members.js";\nconst router = express.Router();\nrouter.get("/about", about);\nrouter.post("/suggest", ${mids}${handler});\nexport default router;\n`;
const MAIN = (before = "", after = "") => `import express from "express";\nimport rateLimit from "express-rate-limit";\nimport recipes from "./routes/recipes.js";\nconst app = express();\napp.use(express.json());\n${before}\napp.use("/api/recipes", recipes);\n${after}\napp.listen(3000);\n`;
const express = (routes, main, more = {}) => ({ "server/controllers/recipes.js": CONTROLLER, "server/routes/recipes.js": routes, "server/index.js": main, ...more });

test("F11: a handler in another file is followed from its route (router.post(path, handler))", () => {
  const e = one(express(ROUTES(), MAIN()));
  isOpen(e);
  assert.equal(e.file, "server/routes/recipes.js");
  assert.equal(e.line, lineOf(ROUTES(), `router.post("/suggest"`));
  assert.equal(e.via, "server/controllers/recipes.js");
  isOpen(one(express(ROUTES("", "asyncHandler(suggest)"), MAIN())));
});

test("F11: a controller object, CommonJS, and a service one step further", () => {
  isOpen(one({
    "routes/recipes.js": `const express = require("express");\nconst ctrl = require("../controllers/recipes");\nconst router = express.Router();\nrouter.route("/suggest").post(ctrl.suggest);\nmodule.exports = router;\n`,
    "controllers/recipes.js": `const { GoogleGenerativeAI } = require("@google/generative-ai");\nconst g = new GoogleGenerativeAI(process.env.GEMINI_API_KEY);\nconst suggest = async (req, res) => {\n  const model = g.getGenerativeModel({ model: "gemini-2.0-flash" });\n  res.json(await model.generateContent(req.body.dish));\n};\nmodule.exports = { suggest };\n`,
    "index.js": `const express = require("express");\nconst app = express();\napp.use("/api", require("./routes/recipes"));\napp.listen(1);\n`,
  }));
  const svc = one({
    "src/server.ts": `import express from "express";\nimport { RecipeService } from "./services/RecipeService.js";\nconst app = express();\nconst recipes = new RecipeService();\napp.post("/chat", async (req, res) => { res.json(await recipes.reply(req.body.dish)); });\napp.listen(1);\n`,
    "src/services/RecipeService.ts": `import Groq from "groq-sdk";\nexport class RecipeService {\n  private groq = new Groq({ apiKey: process.env.GROQ_API_KEY });\n  async reply(dish: string) {\n    return this.ask(dish);\n  }\n  private async ask(dish: string) {\n    return this.groq.chat.completions.create({ model: "llama-3.1-8b-instant", messages: [{ role: "user", content: dish }] });\n  }\n}\n`,
  });
  assert.equal(svc.provider, "groq");
  isOpen(svc);
});

test("F11: a NestJS controller with a service, and a Fastify plugin", () => {
  const nest = (guard, main = "") => ({
    "src/recipes/recipes.controller.ts": `import { Controller, Post, Body, UseGuards } from "@nestjs/common";\nimport { RecipesService } from "./recipes.service";\n@Controller("recipes")\nexport class RecipesController {\n  constructor(private readonly recipes: RecipesService) {}\n  @Post("suggest")\n${guard}  async suggest(@Body() dto: SuggestDto) {\n    return this.recipes.suggest(dto.dish);\n  }\n}\n`,
    "src/recipes/recipes.service.ts": `import { Injectable } from "@nestjs/common";\nimport OpenAI from "openai";\n@Injectable()\nexport class RecipesService {\n  private readonly ai = new OpenAI();\n  async suggest(dish: string) {\n    return this.ai.chat.completions.create({ model: "gpt-4o-mini", messages: [{ role: "user", content: dish }] });\n  }\n}\n`,
    "src/main.ts": `import { NestFactory } from "@nestjs/core";\nasync function start() { const app = await NestFactory.create(AppModule); ${main} await app.listen(1); }\nstart();\n`,
  });
  isOpen(one(nest("")));
  assert.equal(one(nest("  @UseGuards(MemberGuard)\n")).answers.signIn, "unsure");
  assert.equal(one(nest("", "app.useGlobalGuards(new MemberGuard());")).answers.signIn, "unsure");

  const fast = (before) => ({
    "src/app.ts": `import Fastify from "fastify";\nimport rateLimit from "@fastify/rate-limit";\nimport { recipeRoutes } from "./routes/recipes";\nconst app = Fastify();\n${before}\napp.register(recipeRoutes, { prefix: "/recipes" });\napp.listen({ port: 1 });\n`,
    "src/routes/recipes.ts": `import OpenAI from "openai";\nconst ai = new OpenAI();\nexport async function recipeRoutes(fastify) {\n  fastify.post("/suggest", async (request, reply) => {\n    return ai.chat.completions.create({ model: "gpt-4o-mini", messages: [{ role: "user", content: request.body.dish }] });\n  });\n}\n`,
  });
  isOpen(one(fast("")));
  assert.equal(one(fast("app.register(rateLimit, { max: 10 });")).answers.rateLimit, "yes");
  assert.equal(one(fast("app.register(rateLimit, { max: 10, global: false });")).answers.rateLimit, "unsure");
});

test("F11: middleware on the route is read; sign-in in another file is 'not sure'", () => {
  const e = one(express(ROUTES("requireMember, "), MAIN(), { "server/middleware/members.js": "export function requireMember(req, res, next) { if (!req.cookies.m) return res.status(401).end(); next(); }\n" }));
  assert.equal(e.answers.signIn, "unsure");
  notSureOpen(e);
  // A name that says nothing, in a file whose code refuses with a 401.
  const plain = { "server/middleware/gate.js": "export default (req, res, next) => { if (!lookup(req)) return res.status(401).end(); next(); };\n" };
  assert.equal(one(express(`import gate from "../middleware/gate.js";\n${ROUTES("gate, ")}`, MAIN(), plain)).answers.signIn, "unsure");
  // Middleware that has nothing to do with sign-in changes nothing.
  isOpen(one(express(`import tidy from "../middleware/tidy.js";\n${ROUTES("tidy, ")}`, MAIN(), { "server/middleware/tidy.js": "export default (req, res, next) => { req.body.dish = String(req.body.dish); next(); };\n" })));
});

test("F11: only the function that pays counts, not everything in its file", () => {
  const r = run({ "lib/ai.ts": `import OpenAI from "openai";\nconst ai = new OpenAI();\nexport const price = (n) => n * 2;\nexport async function suggest(dish) { return ai.responses.create({ model: "gpt-4o-mini", input: dish }); }\n`, "app/api/price/route.ts": `import { price } from "@/lib/ai";\nexport async function GET() { return Response.json(price(2)); }\n`, "app/api/suggest/route.ts": `import { suggest } from "@/lib/ai";\nexport async function POST(req) { const { dish } = await req.json(); return Response.json(await suggest(dish)); }\n` });
  assert.deepEqual(r.endpoints.map((e) => e.file), ["app/api/suggest/route.ts"]);
});

test("F11: an SDK client made in another file, and an edge function's shared helper", () => {
  isOpen(one({ "lib/client.ts": `import OpenAI from "openai";\nexport const ai = new OpenAI();\n`, [ROUTE]: next("", `ai.responses.create({ model: "gpt-4o-mini", instructions: "Suggest a recipe.", input: dish })`, `import { ai } from "@/lib/client";`) }));
  isOpen(one({ "supabase/functions/_shared/llm.ts": `export async function ask(dish) { return ${OPENAI}; }\n`, [EDGE]: `import { ask } from "../_shared/llm.ts";\nDeno.serve(async (req) => { const { dish } = await req.json(); return Response.json(await ask(dish)); });\n` }));
});

test("F12: an import written ./x.js finds x.ts, and @/ finds the app's own folder in a repository of several", () => {
  const svc = `import Groq from "groq-sdk";\nconst groq = new Groq();\nexport async function ask(dish: string) { return groq.chat.completions.create({ model: "llama-3.1-8b-instant", messages: [{ role: "user", content: dish }] }); }\n`;
  const app = (spec) => `import express from "express";\nimport { ask } from "${spec}";\nconst app = express();\napp.post("/chat", async (req, res) => { res.json(await ask(req.body.dish)); });\napp.listen(1);\n`;
  isOpen(one({ "api-server/src/index.ts": app("./services/chef.js"), "api-server/src/services/chef.ts": svc }));
  isOpen(one({ "api-server/src/index.mts": app("./services/chef.mjs"), "api-server/src/services/chef.mts": svc }));
  isOpen(one({ "apps/web/app/api/x/route.ts": `import { ask } from "@/lib/chef";\nexport async function POST(req) { const { dish } = await req.json(); return Response.json(await ask(dish)); }\n`, "apps/web/lib/chef.ts": svc }));
  // A real .js file is still the first choice.
  assert.equal(run({ "s/index.js": app("./chef.js"), "s/chef.js": "export const ask = (x) => x;\n", "s/chef.ts": svc }).endpoints.length, 0);
});

test("F13: a limiter set up in the main file before the router is mounted counts", () => {
  const e = one(express(ROUTES(), MAIN("app.use(rateLimit({ windowMs: 60000, limit: 10 }));")));
  assert.equal(e.answers.rateLimit, "yes");
  assert.equal(e.finding.rule, "public-no-budget");
  const named = one(express(ROUTES(), MAIN(`const slow = rateLimit({ limit: 5 });\napp.use("/api", slow);`)));
  assert.equal(named.answers.rateLimit, "yes");
});

test("F13: a limiter on another path, after the mount, or on another route doesn't count", () => {
  isOpen(one(express(ROUTES(), MAIN(`app.use("/api/login", rateLimit({ limit: 5 }));`))));
  isOpen(one(express(ROUTES(), MAIN("", "app.use(rateLimit({ limit: 5 }));"))));
  isOpen(one({ "server.js": `import express from "express";\nimport rateLimit from "express-rate-limit";\nconst app = express();\napp.use(express.json());\nconst slow = rateLimit({ limit: 5 });\napp.post("/login", slow, (req, res) => res.end());\napp.post("/suggest", async (req, res) => { const dish = req.body.dish; res.json(await ${OPENAI}); });\napp.listen(1);\n` }));
});

test("F13: a Hono app that is itself the server has nothing above it; one nobody is seen mounting is 'not sure'", () => {
  const app = (end) => `import { Hono } from "hono";\nconst app = new Hono();\napp.post("/x", async (c) => {\n  const { dish } = await c.req.json();\n  return c.json(await ${OPENAI});\n});\n${end}\n`;
  isOpen(one({ "src/index.ts": app("export default app;") }));
  isOpen(one({ "src/index.ts": app("export default { port: 3000, fetch: app.fetch };") }));
  isOpen(one({ "supabase/functions/x/index.ts": app("Deno.serve(app.fetch);") }));
  notSureOpen(one({ "src/routes/dishes/index.ts": app("export default app;") }));
  // The file that takes it in has a limiter in front.
  const front = `import { Hono } from "hono";\nimport dishes from "./dishes";\nimport { rateLimiter } from "hono-rate-limiter";\nconst app = new Hono();\napp.use("*", rateLimiter({ limit: 5 }));\napp.route("/dishes", dishes);\nexport default app;\n`;
  assert.notEqual(one({ "src/index.ts": front, "src/dishes.ts": app("export default app;") }).answers.rateLimit, "no");
});

test("F13: a mount address that isn't written out can't rule a limiter in or out", () => {
  const main = MAIN(`app.use("/api", rateLimit({ limit: 5 }));`).replace(`app.use("/api/recipes", recipes)`, "app.use(PREFIX, recipes)");
  notSureOpen(one(express(ROUTES(), main)));
});

test("F13: two main files, one with a limiter and one without, is 'not sure'; so is a router nobody is seen mounting", () => {
  const e = one(express(ROUTES(), MAIN("app.use(rateLimit({ limit: 5 }));"), { "server/dev.js": MAIN() }));
  assert.equal(e.answers.rateLimit, "unsure");
  assert.equal(e.finding.sure, false);
  isOpen(one(express(ROUTES(), MAIN(), { "server/dev.js": MAIN() })));
  const { "server/index.js": _, ...unmounted } = express(ROUTES(), MAIN());
  notSureOpen(one(unmounted));
});

// ---------- F14: hand-written limits

test("F14: a hand-written limit that ends in a 429 is 'not sure', not 'no'", () => {
  const own = `const hits = new Map();\nfunction allow(ip) {\n  const n = (hits.get(ip) ?? 0) + 1;\n  hits.set(ip, n);\n  return n <= 10;\n}`;
  const e = one({ [ROUTE]: next(`  if (!allow(req.headers.get("x-forwarded-for"))) return new Response("Slow down", { status: 429 });`, OPENAI, own) });
  assert.equal(e.answers.rateLimit, "unsure");
  notSureOpen(e);
  const cap = one({ [ROUTE]: next(`  const { count } = await db.from("ai_calls").select("*", { count: "exact" }).eq("day", today);\n  if (count >= settings.daily_max) return new Response("Daily limit used up", { status: 403 });`) });
  assert.equal(cap.answers.rateLimit, "unsure");
});

test("F14: passing on the provider's own 429, or a 429 after the call, isn't a limit", () => {
  isOpen(one({ [ROUTE]: next("").replace("return Response.json(await r.json());", `if (r.status === 429) return new Response("Busy", { status: 429 });\n  return Response.json(await r.json());`) }));
  const two = run({ [ROUTE]: next(`  const first = await fetch("https://api.anthropic.com/v1/messages", { method: "POST" });\n  if (first.status === 429) return new Response("Busy", { status: 429 });`) });
  assert.equal(two.endpoints.length, 2);
  for (const e of two.endpoints) assert.equal(e.answers.rateLimit, "no", e.provider);
  isOpen(one({ [ROUTE]: next("", OPENAI, "function unused(ip) { if (seen(ip)) return new Response('Slow down', { status: 429 }); }") }));
});

test("F14: a limiter counts only when it is the limiter that stops the request", () => {
  const head = `import { Ratelimit } from "@upstash/ratelimit";\nconst ratelimit = new Ratelimit({ redis, limiter: Ratelimit.slidingWindow(5, "1 m") });`;
  assert.equal(one({ [ROUTE]: next(`  const { success } = await ratelimit.limit(ip);\n  if (!success) return new Response("Slow down", { status: 429 });`, OPENAI, head) }).answers.rateLimit, "yes");
  assert.equal(one({ [ROUTE]: next(`  const { success } = await ratelimit.limit(ip);\n  console.log(success);`, OPENAI, head) }).answers.rateLimit, "unsure");
  // A query's own .limit(), and a table that is only written to.
  isOpen(one({ [ROUTE]: next(`  const { rows } = await db.from("dishes").select().limit(10);\n  if (!rows) return new Response("None", { status: 404 });`, OPENAI, head) }));
  assert.equal(one({ [ROUTE]: next(`  await db.from("rate_limits").insert({ ip });\n  if (!dish) return new Response("Which dish?", { status: 400 });`) }).answers.rateLimit, "unsure");
});

// ---------- F15: the caller's own key

test("F15: a route that spends the caller's own key is low, not an open bill", () => {
  const gem = (key, take = "const { prompt, apiKey } = await request.json();") => `export async function POST(request) {\n  ${take}\n  const r = await fetch(\`https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent?key=\${${key}}\`, { method: "POST", body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }] }) });\n  return Response.json(await r.json());\n}\n`;
  const e = one({ [ROUTE]: gem("apiKey") });
  assert.equal(e.finding.rule, "callers-own-key");
  assert.equal(e.finding.severity, "low");
  assert.equal(one({ [ROUTE]: gem("key", `const { prompt } = await request.json();\n  const key = request.headers.get("x-gemini-key");`) }).finding.rule, "callers-own-key");
  // Any way back to the owner's key keeps it open.
  for (const [k, t] of [["apiKey || process.env.GEMINI_API_KEY"], ["key", "const { prompt, apiKey } = await request.json();\n  const key = apiKey ?? process.env.GEMINI_API_KEY;"], ["apiKey", "let { prompt, apiKey } = await request.json();\n  if (!apiKey) apiKey = process.env.GEMINI_API_KEY;"], ["apiKey", "const { prompt, apiKey = process.env.GEMINI_API_KEY } = await request.json();"], ["process.env.GEMINI_API_KEY"], ["apiKey", "const { prompt, apiKey = OUR_KEY } = await request.json();"]]) {
    const x = one({ [ROUTE]: gem(k, t) });
    assert.equal(x.finding.severity, "critical", k);
    assert.equal(x.finding.sure, true, k);
  }
});

test("F15: the key is followed into a helper; an SDK that falls back to the server's key is 'not sure'", () => {
  const helper = (arg) => `async function ask(prompt, key) {\n  return fetch("https://api.openai.com/v1/chat/completions", { method: "POST", headers: { Authorization: \`Bearer \${key}\` }, body: JSON.stringify({ model: "gpt-4o-mini", messages: [{ role: "user", content: prompt }] }) });\n}\nexport async function POST(req) {\n  const { prompt, apiKey } = await req.json();\n  return ask(prompt, ${arg});\n}\n`;
  assert.equal(one({ [ROUTE]: helper("apiKey") }).finding.rule, "callers-own-key");
  assert.equal(one({ [ROUTE]: helper("process.env.OPENAI_API_KEY") }).finding.severity, "critical");
  const sdk = (check) => `import OpenAI from "openai";\nexport async function POST(req) {\n  const { prompt, apiKey } = await req.json();\n${check}\n  const ai = new OpenAI({ apiKey });\n  return Response.json(await ai.responses.create({ model: "gpt-4o-mini", input: prompt }));\n}\n`;
  notSureOpen(one({ [ROUTE]: sdk("") }));
  assert.equal(one({ [ROUTE]: sdk(`  if (!apiKey) return new Response("Send your key", { status: 400 });`) }).finding.rule, "callers-own-key");
});

// ---------- F16: a shared secret

test("F16: a header compared with the server's secret, then a 401, is sign-in", () => {
  const good = `  const secret = process.env.CRON_SECRET;\n  if (!secret || req.headers.get("authorization") !== \`Bearer \${secret}\`) ${DENY}`;
  const e = one({ [ROUTE]: next(good) });
  assert.equal(e.answers.signIn, "yes");
  assert.notEqual(e.finding.severity, "critical");
  assert.equal(one({ [EDGE]: helperFile(`    const want = Deno.env.get("JOB_SECRET");\n    if (!want) return new Response("Off", { status: 500 });\n    if (req.headers.get("x-job") !== want) return new Response("No", { status: 401 });`) }).answers.signIn, "yes");
});

test("F16: a check that can be skipped, or compares with something public, isn't sign-in", () => {
  const weak = {
    "skipped when unset": `  const secret = process.env.CRON_SECRET;\n  if (secret && req.headers.get("authorization") !== \`Bearer \${secret}\`) ${DENY}`,
    "'Bearer undefined' when unset": `  if (req.headers.get("authorization") !== \`Bearer \${process.env.CRON_SECRET}\`) ${DENY}`,
    "a default in the code": `  const secret = process.env.CRON_SECRET || "letmein";\n  if (!secret || req.headers.get("authorization") !== \`Bearer \${secret}\`) ${DENY}`,
  };
  for (const [why, g] of Object.entries(weak)) {
    const e = one({ [ROUTE]: next(g) });
    assert.equal(e.answers.signIn, "unsure", why);
    notSureOpen(e);
  }
  isOpen(one({ [ROUTE]: next(`  const anon = process.env.SUPABASE_ANON_KEY;\n  if (!anon || req.headers.get("apikey") !== anon) ${DENY}`) }));
  isOpen(one({ [ROUTE]: next(`  const k = process.env.NEXT_PUBLIC_APP_TOKEN;\n  if (!k || req.headers.get("x-app") !== k) ${DENY}`) }));
  isOpen(one({ [ROUTE]: next(`  const secret = process.env.CRON_SECRET;\n  if (!secret || req.headers.get("authorization") !== \`Bearer \${secret}\`) console.log("bad caller");`) }));
});

// ---------- F17: admins only

test("F17: an admin-only function is low, not 'any signed-in user'", () => {
  const admin = (role) => `Deno.serve(async (req) => {\n  const { data: { user } } = await supabase.auth.getUser(token);\n  if (!user) return new Response("Sign in", { status: 401 });\n  const { messages, isAdmin: claimed } = await req.json();\n${role}\n  return fetch("https://api.openai.com/v1/chat/completions", { method: "POST", body: JSON.stringify({ model: "gpt-4o-mini", messages }) });\n});\n`;
  const lookup = `  const { data: roles } = await supabase.from("user_roles").select("role").eq("user_id", user.id);\n  const isAdmin = roles?.some((r) => r.role === "admin");\n`;
  const e = one({ [EDGE]: admin(`${lookup}  if (!isAdmin) throw new Error("Admins only");`) });
  assert.equal(e.finding.rule, "admin-no-limit");
  assert.equal(e.finding.severity, "low");
  const { rule } = one({ [EDGE]: admin(`  const { data: p } = await supabase.from("profiles").select("role").single();\n  if (p.role !== "admin") return new Response("No", { status: 403 });`) }).finding;
  assert.equal(rule, "admin-no-limit");
  for (const [why, g] of Object.entries({
    "nothing checked": "",
    "looked up, not acted on": `${lookup}  console.log(isAdmin);`,
    "the caller says so": `  if (!claimed) throw new Error("Admins only");\n  const isAdmin = claimed;\n  if (!isAdmin) throw new Error("Admins only");`,
    "a field users can change": `  const isAdmin = await Promise.resolve(user.user_metadata.role === "admin");\n  if (!isAdmin) throw new Error("Admins only");`,
    "or anyone else who pays": `${lookup}  if (!isAdmin && !user.paid) throw new Error("No");`,
  })) assert.equal(one({ [EDGE]: admin(g) }).finding.rule, "signed-in-open-proxy", why);
});

// ---------- F3, F18 to F20: keys in the browser

const AIZA = `AIza${"METERLOCKFAKE".padEnd(35, "0")}`;
const keys = (files) => run(files).findings.filter((f) => f.key);
const FIREBASE = `export const firebaseConfig = {\n  apiKey: import.meta.env.VITE_FIREBASE_API_KEY || "${AIZA}",\n  authDomain: "garden.firebaseapp.com",\n  projectId: "garden",\n};\n`;

test("F3: a Firebase web key or a Google Maps key isn't a paid AI key", () => {
  assert.equal(AIZA.length, 39);
  assert.deepEqual(keys({ "src/lib/firebase.ts": FIREBASE, "server/firebase.js": FIREBASE.replace("import.meta", "process") }), []);
  assert.deepEqual(keys({ "src/components/Map.tsx": `const GOOGLE_MAPS_API_KEY = "${AIZA}";\nexport const src = \`https://maps.googleapis.com/maps/api/js?key=\${GOOGLE_MAPS_API_KEY}\`;\nexport const s2 = "https://maps.googleapis.com/maps/api/js?key=${AIZA}";\n` }), []);
});

test("F3: the same key is still reported when Firebase's AI library or this file uses it for Gemini, and 'not sure' when only the project does", () => {
  const ai = keys({ "src/lib/firebase.ts": FIREBASE, "src/lib/ai.ts": `import { getAI } from "firebase/ai";\n` });
  assert.deepEqual(ai.map((f) => [f.rule, f.severity, f.sure]), [["key-in-browser", "critical", true]]);
  const same = keys({ "src/lib/firebase.ts": `${FIREBASE}export const u = "https://generativelanguage.googleapis.com/v1beta/models?key=" + firebaseConfig.apiKey;\n` });
  assert.equal(same[0].sure, true);
  const elsewhere = keys({ "src/lib/firebase.ts": FIREBASE, "server/ai.js": `import { GoogleGenAI } from "@google/genai";\n` });
  assert.deepEqual(elsewhere.map((f) => [f.severity, f.sure]), [["critical", false]]);
  // A plain Google key in browser code.
  const plain = keys({ "src/lib/ask.ts": `const key = "${AIZA}";\nexport const u = window.location.href;\n` });
  assert.deepEqual(plain.map((f) => [f.rule, f.sure]), [["key-in-browser", true]]);
  // A Firebase config above doesn't hide a second key below it.
  assert.equal(keys({ "src/lib/two.ts": `${FIREBASE}export const other = "${AIZA}";\n` })[0].key.line, 6);
});

test("F18: a variable's name in a message or help text isn't a key; the first real read is the one reported", () => {
  const help = `export function Help() {\n  if (!ready) throw new Error("Please add VITE_OPENAI_API_KEY to your .env file");\n  return <p>Set VITE_OPENAI_API_KEY, then restart.</p>;\n}\n`;
  assert.deepEqual(keys({ "src/Help.tsx": help }), []);
  const code = `${help}const key = import.meta.env.VITE_OPENAI_API_KEY;\n`;
  const [k] = keys({ "src/Help.tsx": code });
  assert.equal(k.rule, "key-name-public");
  assert.equal(k.key.line, lineOf(code, "const key"));
  for (const read of [`const { VITE_OPENAI_API_KEY } = import.meta.env;`, `const k = import.meta.env["VITE_OPENAI_API_KEY"];`, `const k = (import.meta as any).env.VITE_OPENAI_API_KEY;`, `const env = import.meta.env;\nconst k = env.VITE_OPENAI_API_KEY;`, `const k = process.env.NEXT_PUBLIC_OPENAI_API_KEY;`]) {
    const got = keys({ "src/Ask.tsx": `${read}\nexport default () => <b>{k}</b>;\n` });
    assert.deepEqual(got.map((f) => [f.rule, f.sure]), [["key-name-public", true]], read);
  }
});

test("F19: process.env.VITE_* in a Vite app is 'not sure', unless the config puts it in the page", () => {
  const app = (config) => ({ "vite.config.ts": config, "src/ask.tsx": `const c = make(process.env.VITE_OPENAI_API_KEY || "");\nexport default () => <b>{c}</b>;\n` });
  const [k] = keys(app("export default defineConfig({ plugins: [react()] });"));
  assert.equal(k.sure, false);
  assert.match(k.key.note, /may be empty in the browser/);
  assert.equal(keys(app("export default defineConfig({ define: { 'process.env': env } });"))[0].sure, true);
  assert.equal(keys({ "vite.config.ts": "export default {};", "src/ask.tsx": "const c = make(process.env.VITE_OPENAI_API_KEY, import.meta.env.VITE_OPENAI_API_KEY);\nexport default () => <b>{c}</b>;\n" })[0].sure, true);
  assert.equal(keys({ "src/ask.tsx": app("")["src/ask.tsx"] })[0].sure, true, "no Vite config: as before");
});

test("F20: a key-shaped hint in an input box, or a file the app never loads, is 'not sure'", () => {
  const key = ["sk", "proj", "METERLOCKFAKE0000notarealkey0000"].join("-");
  const [p] = keys({ "src/Settings.tsx": `export default () => <input placeholder="${key}" />;\n` });
  assert.equal(p.sure, false);
  assert.equal(keys({ "src/Settings.tsx": `export default () => <input placeholder="${key}" />;\nconst real = "${key}";\n` })[0].sure, true);

  const app = (main) => ({ "index.html": `<div id="root"></div><script type="module" src="/src/main.tsx"></script>`, "vite.config.ts": "export default defineConfig({ plugins: [react()], resolve: { alias: { '@': path.resolve(__dirname, './src') } } });", "src/main.tsx": main, "src/App.tsx": "import './app.css';\nexport default () => <b>hi</b>;\n", "src/lib/old.ts": "export const k = import.meta.env.VITE_OPENAI_API_KEY;\n" });
  assert.deepEqual(keys(app(`import App from "./App";\n`)).map((f) => f.sure), [false]);
  assert.deepEqual(keys(app(`import App from "./App";\nimport "@/lib/old";\n`)).map((f) => f.sure), [true]);
  assert.deepEqual(keys(app(`import App from "./App";\nconst all = import.meta.glob("./lib/*.ts");\n`)).map((f) => f.sure), [true], "loaded by pattern");
  assert.deepEqual(keys(app(`import App from "./Gone";\n`)).map((f) => f.sure), [true], "an import that can't be followed");
});

// ---------- Hostile text

test("F11: a stream's start() in a helper file runs as part of the function it is written in", () => {
  const helper = `export async function answer(dish) {\n  return new Response(new ReadableStream({\n    async start(controller) {\n      const work = async () => { await ${OPENAI}; };\n      await work();\n      controller.close();\n    },\n  }));\n}\n`;
  const route = (before) => `import { answer } from "@/lib/answer";\nexport async function POST(req: Request) {\n  const { dish } = await req.json();\n${before}\n  return answer(dish);\n}\n`;
  isOpen(one({ "lib/answer.ts": helper, [ROUTE]: route("") }));
  // Two files away, with the work in a function beside the stream.
  const ai = `export async function* pieces(dish) {\n  yield await ${OPENAI};\n}\n`;
  const beside = `import { pieces } from "./ai";\nexport async function answer(dish) {\n  const stream = new ReadableStream({\n    async start(controller) { await work(controller); },\n  });\n  async function work(controller) { for await (const p of pieces(dish)) controller.enqueue(p); }\n  return new Response(stream);\n}\n`;
  isOpen(one({ "lib/ai.ts": ai, "lib/answer.ts": beside, [ROUTE]: route("") }));
  assert.equal(one({ "lib/answer.ts": helper, [ROUTE]: route(`  const { data: { user } } = await supabase.auth.getUser();\n  if (!user) ${DENY}`) }).answers.signIn, "yes");
});

// A bound on the search may cost detail, never a finding.
test("bounds: more callers, mounts, steps or assignments than are read never hide an open route or give it a 'yes'", () => {
  const ai = `export async function ask(dish) {\n  return ${OPENAI};\n}\n`;
  // The open route comes after many guarded callers.
  const many = { "lib/ai.ts": ai };
  for (let i = 0; i < 90; i++) many[`app/api/a${String(i).padStart(3, "0")}/route.ts`] = `import { ask } from "@/lib/ai";\nexport async function POST(req: Request) {\n  const { data: { user } } = await supabase.auth.getUser();\n  if (!user) ${DENY}\n  return ask("soup");\n}\n`;
  many["app/api/z/route.ts"] = `import { ask } from "@/lib/ai";\nexport async function POST(req: Request) {\n  const { dish } = await req.json();\n  return ask(dish);\n}\n`;
  const z = run(many).endpoints.find((e) => e.file === "app/api/z/route.ts");
  assert.equal(z.answers.signIn, "no");
  assert.equal(z.status, "finding");
  // A chain longer than the search follows.
  const deep = { "lib/f0.ts": ai.replace("ask", "f0"), [ROUTE]: `import { f20 } from "@/lib/f20";\nexport async function POST(req: Request) {\n  const { dish } = await req.json();\n  return f20(dish);\n}\n` };
  for (let i = 1; i <= 20; i++) deep[`lib/f${i}.ts`] = `import { f${i - 1} } from "./f${i - 1}";\nexport async function f${i}(dish) { return f${i - 1}(dish); }\n`;
  notSureOpen(one(deep));
  // Sixty places mount the router behind a limiter, and one doesn't.
  const mounts = Array.from({ length: 60 }, (_, i) => `const a${i} = express();\na${i}.use(rateLimit({ max: 5 }));\na${i}.use("/x", dishes);`).join("\n");
  const router = `import express from "express";\nconst router = express.Router();\nrouter.post("/ask", async (req, res) => {\n  const dish = req.body.dish;\n  res.json(await ${OPENAI});\n});\nexport default router;\n`;
  assert.notEqual(one({ "server.ts": `import express from "express";\nimport rateLimit from "express-rate-limit";\nimport dishes from "./dishes";\n${mounts}\nconst last = express();\nlast.use("/x", dishes);\nlast.listen(1);\n`, "dishes.ts": router }).answers.rateLimit, "yes");
  // The server's own key comes in after many other values.
  const key = `  let key = req.headers.get("x-key");\n${"  key = key.trim();\n".repeat(25)}  key = key || process.env.OPENAI_API_KEY;`;
  isOpen(one({ [ROUTE]: next(key, OPENAI.replace("${process.env.OPENAI_API_KEY}", "${key}")) }));
});

test("F6: a live route is judged by its own place, not by where its helper is kept", () => {
  const ai = `export async function ask(dish) {\n  return ${OPENAI};\n}\n`;
  isOpen(one({ "lib/old/ai.ts": ai, [ROUTE]: `import { ask } from "@/lib/old/ai";\nexport async function POST(req: Request) {\n  const { dish } = await req.json();\n  return ask(dish);\n}\n` }));
  // A router in routes/archive/ that the live server mounts.
  isOpen(one({
    "server.ts": `import express from "express";\nimport archive from "./routes/archive/index";\nconst app = express();\napp.use("/archive", archive);\napp.listen(1);\n`,
    "routes/archive/index.ts": `import express from "express";\nconst router = express.Router();\nrouter.post("/ask", async (req, res) => {\n  const dish = req.body.dish;\n  res.json(await ${OPENAI});\n});\nexport default router;\n`,
  }));
  // An old helper nothing uses is listed as an old copy.
  assert.deepEqual(run({ "backup/ai.ts": ai }).oldCopies, ["backup/ai.ts"]);
});

test("a Worker's helper used by both its timer and its fetch handler is judged by the fetch handler", () => {
  const worker = (fetchBody) => `async function ask(dish) {\n  return ${OPENAI};\n}\nexport default {\n  async fetch(request, env) {\n    ${fetchBody}\n  },\n  async scheduled(event, env) {\n    await ask("soup");\n  },\n};\n`;
  isOpen(one({ "src/worker.js": worker(`const { dish } = await request.json();\n    return ask(dish);`) }));
});

test("code on the same line as an import is still read", () => {
  isOpen(one({ [ROUTE]: `import { log } from "@/lib/log"; export async function POST(req) { const { dish } = await req.json(); return ${OPENAI}; }` }));
});

test("a paid call with no route is listed, not dropped", () => {
  const r = run({ "scripts/fill.mjs": `const dish = "soup";\nawait ${OPENAI};\n` });
  assert.equal(r.endpoints.length, 0);
  assert.deepEqual(r.unconnected.map((c) => [c.file, c.line, c.provider]), [["scripts/fill.mjs", 2, "openai"]]);
});

test("hostile: text built to make the new readers slow finishes quickly", () => {
  const x = (s) => s.repeat(Math.floor(200_000 / s.length));
  const files = new Map([
    ["app/api/a/route.ts", `import OpenAI from "openai";\nconst o = new OpenAI();\nexport async function POST(req) { ${x("if (a) { return 401; } ")} return o.responses.create({ input: 1 }); }`],
    ["app/api/b/route.ts", `const U = "https://api.openai.com/v1"; ${x("const a = ")} fetch(U)`],
    ["app/api/c/route.ts", `export const POST = async (r) => { ${x("a=>")} fetch("https://api.openai.com/v1") }`],
    ["app/api/d/route.ts", `import OpenAI from "openai";\nnew OpenAI();\n${x("function f(a){ return f(a) }\n")} async function g(){ return x.responses.create({}) }`],
    ["app/api/e/route.ts", `const U = "https://api.openai.com/v1"; ${x("fetch(U);")}`],
    ["src/f.tsx", x("{import.meta.env.VITE_OPENAI_API_KEY}")],
  ]);
  for (const [n, text] of files) {
    const t0 = performance.now();
    analyze(new Map([[n, text]]));
    const ms = performance.now() - t0;
    assert.ok(ms < 5000, `${n} took ${Math.round(ms)} ms`);
  }
});

test("the note names the guard whose answer can end the request, not the first helper given the request", () => {
  const head = `import { tagLoggedPath } from "@acme/log";`;
  for (const back of ["refusal", "withHeaders(refusal)"]) {
    const e = one({ [ROUTE]: next(`  const tagged = tagLoggedPath(req);\n  const { nightRefusal } = await import("@acme/night");\n  const refusal = nightRefusal(req);\n  if (refusal) return ${back};`, OPENAI, head) });
    notSureOpen(e);
    assert.match(e.notes.join("\n"), /nightRefusal\(\) comes from .*it may check sign-in/);
    assert.doesNotMatch(e.notes.join("\n"), /tagLoggedPath\(\).*it may check sign-in/);
  }
});

// ---------- Found by reading the apps whose findings went quiet after the fixes above

test("an address picked with ? : over several lines is still tied to its request", () => {
  const OR = `"https://openrouter.ai/api/v1/chat/completions"`, OA = `"https://api.openai.com/v1/chat/completions"`;
  const send = `const r = await fetch(url, { method: "POST", body: JSON.stringify({ model: "m", messages }) })`;
  const route = (set) => `export async function POST(req) {\n  const { messages, p } = await req.json()\n  const big = !!process.env.BIG\n  ${set}\n  ${send}\n  return Response.json(await r.json())\n}`;
  for (const set of [`const url = big\n    ? ${OR}\n    : ${OA}`, `const url = big ?\n    ${OR} :\n    ${OA};`, `const url = p === "big" ? ${OR} : ${OA}`, `const url: string = p === "big"\n    ? ${OR}\n    : ${OA}`]) {
    const r = run({ [ROUTE]: route(set) });
    assert.deepEqual(r.endpoints.map((e) => e.provider).sort(), ["openai", "openrouter"], set);
    for (const f of r.findings) { assert.equal(f.sure, true, set); assert.equal(f.severity, "critical"); }
  }
  // Control: an address that is only printed is still not tied to a request.
  const c = run({ [ROUTE]: route(`const url = "https://example.com/hook"\n  console.log(big\n    ? ${OR}\n    : ${OA})`) });
  assert.ok(c.findings.every((f) => !f.sure));
});

test("another router mounted at the same address isn't a sign-in check, unless it runs code for every request", () => {
  const server = `const express = require("express");\nconst app = express();\napp.use(express.json());\napp.use("/api/mood", require("./routes/mood"));\napp.use("/api/mood", require("./routes/ideas"));\napp.listen(3000);`;
  const ideas = `const router = require("express").Router();\nrouter.post("/ideas", async (req, res) => {\n  const r = await fetch("https://api.openai.com/v1/chat/completions", { method: "POST", headers: { Authorization: "Bearer " + process.env.OPENAI_API_KEY }, body: JSON.stringify({ model: "m", messages: req.body.messages }) });\n  res.json(await r.json());\n});\nmodule.exports = router;`;
  const mood = (extra) => `const router = require("express").Router();\nconst auth = require("../auth");\n${extra}\nrouter.get("/", auth, (req, res) => { if (!req.user) return res.status(401).end(); res.json([]); });\nmodule.exports = router;`;
  const auth = `module.exports = (req, res, next) => { if (!req.headers.authorization) return res.status(401).end(); next(); };`;
  isOpen(one({ "server.js": server, "routes/ideas.js": ideas, "routes/mood.js": mood(""), "auth.js": auth }));
  notSureOpen(one({ "server.js": server, "routes/ideas.js": ideas, "routes/mood.js": mood("router.use(auth);"), "auth.js": auth }));
  // Control: middleware loaded the same way may be a check.
  notSureOpen(one({ "server.js": server.replace("./routes/mood", "./auth"), "routes/ideas.js": ideas, "auth.js": auth }));
});
