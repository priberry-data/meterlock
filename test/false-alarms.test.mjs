// The mistakes found by reading 80 open calls in TanStack Start apps, December 2026. Each fix has a control: code of the
// same shape that really is open and must still be a sure finding. All code here is made up, and every key is FAKE.
import { test } from "node:test";
import assert from "node:assert/strict";
import { analyze } from "../src/check/analyze.mjs";

const run = (files) => analyze(new Map(Object.entries(files)));
const only = (files) => { const r = run(files); assert.equal(r.endpoints.length, 1, JSON.stringify(r.endpoints.map((e) => [e.file, e.line, e.provider]))); return r.findings.find((f) => f.endpoint); };
const open = (files) => { const f = only(files); assert.equal(f?.severity, "critical", JSON.stringify(f)); assert.equal(f.sure, true, JSON.stringify(f.endpoint.notes)); };
const notSure = (files, note) => { const f = only(files); assert.equal(f?.severity, "critical"); assert.equal(f.sure, false); assert.notEqual(f.endpoint.status, "clear"); if (note) assert.match(f.endpoint.notes.join(" "), note); };

const CALL = `await fetch("https://api.openai.com/v1/chat/completions", { method: "POST", headers: { Authorization: \`Bearer \${process.env.OPENAI_API_KEY}\` }, body: JSON.stringify({ model: "gpt-4o-mini", max_tokens: 200, messages: [{ role: "system", content: "Name one garden bird." }] }) })`;
const FN = "src/lib/birds.functions.ts";
const PAGE = { "src/routes/index.tsx": `import { nameBird } from "@/lib/birds.functions";\nexport const Page = () => <button onClick={() => nameBird({ data: {} })}>Name</button>;\n` };
const fn = (before, { head = "", file = FN, page = PAGE, call = CALL } = {}) => ({ [file]: `import { createServerFn } from "@tanstack/react-start";\n${head}\nexport const nameBird = createServerFn({ method: "POST" }).handler(async ({ data }) => {\n${before}\n  const r = ${call};\n  return r.json();\n});\n`, ...page });
const API = "src/routes/api/birds.ts";
const route = (before, { head = "", call = CALL, file = API } = {}) => ({ [file]: `import { createFileRoute } from "@tanstack/react-router";\n${head}\nexport const Route = createFileRoute("/api/birds")({ server: { handlers: { POST: async ({ request }) => {\n${before}\n  const r = ${call};\n  return Response.json(await r.json());\n} } } });\n` });

test("sign-in one helper away: a local helper that calls an imported sign-in check is 'not sure'", () => {
  const head = `import { requireUserId } from "./session.server";\nimport { db } from "./db";\nasync function ownedNest(id) {\n  const userId = await requireUserId();\n  const [nest] = await db.find(id, userId);\n  if (!nest) throw new Error("not found");\n  return nest;\n}`;
  notSure(fn("  const nest = await ownedNest(data.id);", { head }), /ownedNest\(\) may check sign-in/);
  open(fn("", { head })); // the helper is there and nobody calls it
  open(fn("  const nest = await loadNest(data.id);", { head: head.replace("await requireUserId()", "data.userId").replace("ownedNest", "loadNest") }));
  // Names that only look like a sign-in check.
  for (const name of ["requireApiKey", "getUserPrompt", "loadAuthors", "verifyTurnstile", "requireEnv"]) open(fn("  const x = await prepare(data.id);", { head: `import { ${name} } from "./x";\nasync function prepare(id) {\n  return ${name}(id);\n}` }));
});

test("sign-in in a local helper that refuses with its own 401 is 'not sure', if its answer is used", () => {
  const head = `async function staffOnly(request) {\n  const token = request.headers.get("authorization");\n  if (!token) return new Response("Staff only", { status: 401 });\n  const r = await fetch("https://db.example/auth/v1/user", { headers: { authorization: token } });\n  if (!r.ok) return new Response("Expired", { status: 401 });\n  return null;\n}`;
  notSure(route("  const refused = await staffOnly(request);\n  if (refused) return refused;", { head }), /staffOnly\(\) may check sign-in/);
  open(route("  await staffOnly(request);", { head })); // the answer is thrown away
  open(route("", { head }));
  // A 401 passed on from a provider, or for a key the server is missing, isn't about the caller.
  open(route("  const w = await weather();\n  if (w) return w;", { head: `async function weather() {\n  const r = await fetch("https://weather.example/now");\n  if (r.status === 401) return new Response("Weather said no", { status: 401 });\n  return null;\n}` }));
  open(route("  const w = checkSetup();\n  if (w) return w;", { head: `function checkSetup() {\n  const apiKey = process.env.OPENAI_API_KEY;\n  if (!apiKey) return new Response("No key", { status: 401 });\n  return null;\n}` }));
});

test("a limit in a local helper that keeps its own count is 'not sure', if its answer is used", () => {
  const head = `let used = 0, since = 0;\nasync function acquireQuota() {\n  if (Date.now() - since > 60000) { used = 0; since = Date.now(); }\n  return ++used < 20;\n}`;
  notSure(route("  if (!(await acquireQuota().catch(() => false))) return Response.json({ reply: null });", { head }), /acquireQuota\(\) may limit requests/);
  notSure(route("  const [facts, quota] = await Promise.all([loadFacts(), acquireQuota()]);\n  if (!quota) return Response.json({ reply: null });", { head: `${head}\nasync function loadFacts() { return []; }` }));
  open(route("  await acquireQuota();", { head }));
  open(route("", { head }));
  open(route("  const size = clampLimit(5);\n  if (!size) return Response.json({});", { head: "function clampLimit(n) { return Math.min(n, 10); }" }));
});

test("a server function nothing uses is 'not sure'; one that is used, in any way, is open", () => {
  notSure(fn("", { page: {} }), /Nothing in the files read uses this server function/);
  open(fn(""));
  open(fn("", { page: { "src/a.tsx": `import * as birds from "./lib/birds.functions";\nbirds.nameBird();` } }));
  open(fn("", { page: { "src/a.tsx": `export { nameBird as go } from "./lib/birds.functions";` } }));
  open(fn("", { page: { "src/a.tsx": `const { nameBird } = await import("./lib/birds.functions");\nnameBird();` } }));
  open({ [FN]: `${fn("")[FN]}\nexport const again = () => nameBird();\n` });
  notSure(fn("", { page: { "src/birds.test.ts": `import { nameBird } from "./lib/birds.functions";` } }));
  open(route("")); // a route has an address of its own, whoever mentions it
});

test("an example or docs folder beside the app is 'not sure'; a route called docs or example is as open as any", () => {
  notSure(route("", { file: "examples/chat/src/routes/api/birds.ts" }), /examples folder/);
  notSure(route("", { file: "docs/src/routes/api/birds.ts" }), /docs folder/);
  open(route("", { file: "src/routes/docs/birds.ts" }));
  open(route("", { file: "src/routes/examples/birds.ts" }));
  open(route("", { file: "apps/web/src/routes/api/birds.ts" }));
});

test("the caller's own key: in the address, as one of two fields, or through a schema", () => {
  const gemini = (key) => `await fetch(\`https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent?key=\${encodeURIComponent(${key})}\`, { method: "POST", body: JSON.stringify({ contents: [{ parts: [{ text: "Name one garden bird." }] }] }) })`;
  const own = (files) => { const f = only(files); assert.equal(f.rule, "callers-own-key", JSON.stringify(f.endpoint)); };
  own(fn("", { call: gemini("data.geminiKey") }));
  own(route(`  const { a, b } = await request.json();\n  const key = a || b || "";`, { call: gemini("key") }));
  const schema = (s) => `import { z } from "zod";\nconst Body = z.object({ apiKey: ${s} });`;
  const parse = "  const json = await request.json();\n  const parsed = Body.safeParse(json);\n  const { apiKey } = parsed.data;";
  own(route(parse, { head: schema("z.string().max(500)"), call: gemini("apiKey") }));
  // Any way the server's key can get in: it is the owner's bill.
  open(fn("", { call: gemini("data.geminiKey || process.env.GEMINI_API_KEY") }));
  open(fn("", { call: gemini("process.env.GEMINI_API_KEY") }));
  open(route(`  const { a } = await request.json();\n  const key = a || SERVER_KEY;`, { head: `const SERVER_KEY = process.env.GEMINI_API_KEY;`, call: gemini("key") }));
  open(route(`  const { a } = await request.json();\n  const key = a || SERVER_KEY;`, { head: `import { SERVER_KEY } from "./keys";`, call: gemini("key") }));
  open(route(parse, { head: schema("z.string().default(process.env.GEMINI_API_KEY)"), call: gemini("apiKey") }));
  open(route(parse, { head: `import { Body } from "./schema";`, call: gemini("apiKey") }));
  const validated = (v) => ({ [FN]: `import { createServerFn } from "@tanstack/react-start";\nexport const nameBird = createServerFn({ method: "POST" }).inputValidator(${v}).handler(async ({ data }) => {\n  const r = ${gemini("data.geminiKey")};\n  return r.json();\n});\n`, ...PAGE });
  own(validated("(d) => { if (!d?.geminiKey || !d.bird) throw new Error(\"missing\"); return d; }"));
  open(validated("(d) => ({ ...d, geminiKey: d.geminiKey || process.env.GEMINI_API_KEY })"));
  open(validated("Imported"));
});
