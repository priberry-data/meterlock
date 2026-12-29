// Supabase's @supabase/server package (1.x), used the ways its docs show: who the wrapper lets in decides the sign-in
// answer. All code here is made up, and every key is FAKE.
import { test } from "node:test";
import assert from "node:assert/strict";
import { analyze } from "../src/check/analyze.mjs";

const FN = "supabase/functions/chat/index.ts";
const CONFIG = { "supabase/config.toml": "[functions.chat]\nverify_jwt = false\n" };
const AI = `const { prompt } = await req.json();\n  const r = await fetch("https://api.openai.com/v1/chat/completions", { method: "POST", headers: { Authorization: \`Bearer \${Deno.env.get("OPENAI_API_KEY")}\` }, body: JSON.stringify({ model: "gpt-4o-mini", max_tokens: 300, messages: [{ role: "user", content: prompt }] }) });\n  return new Response(r.body);`;
const IMPORT = 'import { withSupabase } from "npm:@supabase/server@1";\n';
const fetchStyle = (cfg, head = IMPORT, body = AI) => `${head}export default {\n  fetch: withSupabase(${cfg}, async (req, ctx) => {\n  ${body}\n  }),\n};\n`;
const serveStyle = (cfg, head = IMPORT) => `${head}Deno.serve(withSupabase(${cfg}, async (req, ctx) => {\n  ${AI}\n}));\n`;
const byName = (cfg, head = IMPORT) => `${head}const chat = async (req, ctx) => {\n  ${AI}\n};\nexport default {\n  fetch: withSupabase(${cfg}, chat),\n};\n`;
const ask = (code) => {
  const r = analyze(new Map(Object.entries({ [FN]: code, ...CONFIG })));
  assert.equal(r.endpoints.length, 1, JSON.stringify(r.endpoints.map((e) => [e.file, e.line])));
  return { signIn: r.endpoints[0].answers.signIn, f: r.findings.find((x) => x.endpoint) };
};
const open = (code) => { const { signIn, f } = ask(code); assert.equal(signIn, "no", code); assert.equal(f.severity, "critical"); assert.equal(f.sure, true); };
const unsure = (code) => { const { signIn, f } = ask(code); assert.equal(signIn, "unsure", code); assert.equal(f.sure, false); };

for (const [name, style] of Object.entries({ fetchStyle, serveStyle, byName })) test(`withSupabase, ${name}: a signed-in mode is sign-in, an open one isn't`, () => {
  for (const cfg of ['{ auth: "user" }', "{ auth: 'user', cors: true }", '{ cors: { headers: { "x-a": "b" } }, auth: "user" }', '{ auth: ["user", "secret"] }', '{ allow: "user" }', "{}", "{ cors: true }"]) {
    const { signIn, f } = ask(style(cfg));
    assert.equal(signIn, "yes", cfg);
    assert.equal(f.rule, "signed-in-open-proxy");
  }
  for (const cfg of ['{ cors: { auth: "user" }, auth: "none" }', '{ auth: "none" }', '{ auth: "publishable" }', '{ auth: "publishable:web" }', '{ auth: ["user", "none"] }', '{ auth: ["user", "publishable:*"] }']) open(style(cfg));
  for (const cfg of ['{ auth: pick({ auth: "user" }) }', "{ auth: mode }", "{ auth }", "{ ...settings }", '{ auth: "user", ...settings }', "settings", '{ auth: strict ? "user" : "none" }', '{ auth: ["user", other] }', '{ auth: "members" }', '{ ["auth"]: "none" }']) unsure(style(cfg));
});

test("withSupabase: the server's own secret key is a job or a function, not a signed-in user", () => {
  for (const cfg of ['{ auth: "secret" }', '{ auth: "secret:jobs" }', '{ auth: ["secret:a", "secret:b"] }']) {
    const { signIn, f } = ask(fetchStyle(cfg));
    assert.equal(signIn, "yes");
    assert.equal(f.rule, "server-no-limit");
    assert.equal(f.severity, "low");
    assert.doesNotMatch(f.title, /signed-in/i);
  }
});

test("the same name from anywhere else proves nothing", () => {
  open(fetchStyle('{ auth: "user" }', "const withSupabase = (o, h) => (req) => h(req, {});\n"));
  for (const from of ["./helpers.ts", "npm:@supabase/server@1/adapters/hono", "npm:@someone/supabase-server"]) assert.notEqual(ask(fetchStyle('{ auth: "user" }', `import { withSupabase } from "${from}";\n`)).signIn, "yes", from);
});

test("a helper the wrapped handler calls is behind the wrapper too; a second, open way in still counts", () => {
  const helper = (cfg) => `${IMPORT}async function answer(req) {\n  ${AI}\n}\nexport default {\n  fetch: withSupabase(${cfg}, async (req, ctx) => {\n    return await answer(req);\n  }),\n};\n`;
  assert.equal(ask(helper('{ auth: "user" }')).signIn, "yes");
  open(helper('{ auth: "none" }'));
});

test("createSupabaseContext counts when its error ends the request", () => {
  const H = 'import { createSupabaseContext } from "npm:@supabase/server@1";\n';
  const ctx = (cfg, stop = "if (error) return Response.json({ message: error.message }, { status: error.status });") => `${H}export default {\n  fetch: async (req: Request) => {\n  const { data: ctx, error } = await createSupabaseContext(req, ${cfg});\n  ${stop}\n  ${AI}\n  },\n};\n`;
  assert.equal(ask(ctx('{ auth: "user" }')).signIn, "yes");
  assert.notEqual(ask(ctx('{ auth: "user" }', "if (error) console.log(error.message);")).signIn, "yes");
  assert.notEqual(ask(ctx("settings")).signIn, "yes");
  open(ctx('{ auth: "none" }'));
});

test("a scheduled job guarded by its own secret isn't called a signed-in user either", () => {
  const { f } = ask(`Deno.serve(async (req) => {\n  const want = Deno.env.get("JOB_SECRET");\n  if (!want) return new Response("Off", { status: 500 });\n  if (req.headers.get("x-job") !== want) return new Response("No", { status: 401 });\n  ${AI}\n});\n`);
  assert.equal(f.rule, "server-no-limit");
});

test("the new secret keys, one JSON value, compared by hand: a server caller; the publishable ones aren't a check", () => {
  const app = (name, check) => `const keys = JSON.parse(Deno.env.get("${name}")!);\nDeno.serve(async (req) => {\n  ${check}\n  ${AI}\n});\n`;
  const REFUSE = 'return new Response("No", { status: 401 });';
  for (const check of [`if (req.headers.get("apikey") !== keys["default"]) ${REFUSE}`, `const sent = req.headers.get("apikey");\n  if (!sent || sent !== keys.default) ${REFUSE}`]) {
    const { signIn, f } = ask(app("SUPABASE_SECRET_KEYS", check));
    assert.notEqual(signIn, "no", check);
    assert.ok(f.rule === "server-no-limit" || !f.sure, `${f.rule} ${f.sure}`);
    assert.notEqual(ask(app("SUPABASE_PUBLISHABLE_KEYS", check)).signIn, "yes", check);
  }
});
