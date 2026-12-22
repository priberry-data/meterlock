import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { analyze, stripComments } from "../src/check/analyze.mjs";
import { readFolder } from "../src/check/read.mjs";
import { toJson, toSarif, toText } from "../src/check/report.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const pkg = path.join(here, "..");
const fixture = (n) => path.join(pkg, "fixtures", n);
const bin = path.join(pkg, "bin", "meterlock.mjs");
const check = (n) => analyze(readFolder(fixture(n)).files);
const run = (args, opts = {}) => spawnSync(process.execPath, [bin, ...args], { encoding: "utf8", cwd: pkg, env: { ...process.env, NO_COLOR: "1" }, ...opts });
const tmp = () => fs.mkdtempSync(path.join(process.env.METERLOCK_TEST_HOME ?? os.tmpdir(), "bg-"));
const write = (root, rel, text) => {
  const p = path.join(root, ...rel.split("/"));
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, text);
};
// Built at run time so no whole key-shaped string sits in this file.
const FAKE_OPENAI = ["sk", "proj", "METERLOCKFAKE0000notarealkey0000"].join("-");

// ---------- The fixtures

test("Lovable-style edge function: critical open proxy, and the browser key is reported", () => {
  const r = check("lovable-edge");
  assert.equal(r.endpoints.length, 1);
  const f = r.findings.find((x) => x.endpoint);
  assert.equal(f.rule, "open-proxy-no-limit");
  assert.equal(f.severity, "critical");
  assert.equal(f.sure, true);
  assert.equal(f.title, "An open proxy to your OpenAI key with no limit");
  assert.deepEqual(f.endpoint.answers, { signIn: "no", rateLimit: "no", tokenCap: "no", openProxy: "yes", budget: "no", botCheck: "no" });
  assert.ok(f.endpoint.notes.some((n) => /verify_jwt is off for chat/.test(n)));
  const rules = r.findings.filter((x) => x.key).map((x) => x.rule).sort();
  assert.deepEqual(rules, ["ai-sdk-in-browser", "key-in-browser", "key-name-public"]);
});

test("Next.js route with sign-in but no limit: medium, sure", () => {
  const [f] = check("next-auth-no-limit").findings;
  assert.equal(f.rule, "signed-in-no-limit");
  assert.equal(f.severity, "medium");
  assert.equal(f.sure, true);
  assert.equal(f.endpoint.answers.signIn, "yes");
  assert.equal(f.endpoint.answers.tokenCap, "yes");
  assert.equal(f.endpoint.answers.openProxy, "no");
});

test("protected example: clear, no findings", () => {
  const r = check("protected");
  assert.equal(r.findings.length, 0);
  assert.equal(r.endpoints[0].status, "clear");
});

test("v0 server action: critical open proxy (the caller picks model and prompt)", () => {
  const [f] = check("v0-server-action").findings;
  assert.equal(f.rule, "open-proxy-no-limit");
  assert.equal(f.endpoint.kind, "Server action");
  assert.ok(f.endpoint.notes.includes("The caller picks the model."));
});

test("Express app with a request limit but no spending cap: high", () => {
  const [f] = check("express-app").findings;
  assert.equal(f.rule, "public-no-budget");
  assert.equal(f.severity, "high");
  assert.equal(f.endpoint.answers.rateLimit, "yes");
  assert.equal(f.endpoint.answers.tokenCap, "yes");
});

// ---------- Never a false "clear" when the guard is somewhere it can't see

test("auth and limits imported from a file it can't see: 'not sure', never clear", () => {
  const r = check("hidden-auth");
  assert.equal(r.endpoints[0].status, "unsure");
  assert.equal(r.endpoints[0].answers.signIn, "unsure");
  assert.equal(r.endpoints[0].answers.rateLimit, "unsure");
  assert.equal(r.endpoints[0].answers.budget, "unsure");
  assert.equal(r.findings.length, 1);
  assert.equal(r.findings[0].sure, false);
  assert.match(r.findings[0].title, /^Not sure: /);
  assert.ok(!r.endpoints.some((e) => e.status === "clear"));
});

const route = (head, guard) => `import OpenAI from "openai";\n${head}\nconst openai = new OpenAI();\nexport async function POST(req: Request) {\n${guard}\n  const { text } = await req.json();\n  const r = await openai.chat.completions.create({ model: "gpt-4o-mini", max_tokens: 200, messages: [{ role: "system", content: "Summarise." }, { role: "user", content: String(text).slice(0, 4000) }] });\n  return Response.json(r);\n}\n`;
const variants = {
  "an imported helper": [`import { mustBeSignedIn, enforceQuota, rateGate } from "../../../lib/guard";`, "  await mustBeSignedIn(req); await rateGate(req); await enforceQuota(req);"],
  "a namespace import": [`import * as auth from "@acme/auth"; import * as limits from "@acme/limits";`, "  await auth.requireSession(req); await limits.rateLimit(req); await limits.chargeCredits(req);"],
  "a wrapper around the handler": [`import { withAuth } from "@/lib/with-auth";`, ""],
  "Next.js middleware.ts": ["", ""],
};
for (const [name, [head, guard]] of Object.entries(variants)) {
  test(`sign-in in ${name} (not readable here) is 'not sure', not 'no' and not clear`, () => {
    const root = tmp();
    let text = route(head, guard);
    if (name === "a wrapper around the handler") text = text.replace("export async function POST(req: Request) {", "export const POST = withAuth(async (req: Request) => {").replace(/\}\n$/, "});\n");
    write(root, "app/api/sum/route.ts", text);
    if (name === "Next.js middleware.ts") write(root, "middleware.ts", `export { auth as middleware } from "@/auth";\nexport const config = { matcher: ["/api/:path*"] };\n`);
    const r = analyze(readFolder(root).files);
    assert.equal(r.endpoints.length, 1);
    assert.equal(r.endpoints[0].answers.signIn, "unsure");
    assert.notEqual(r.endpoints[0].status, "clear");
    assert.ok(r.findings.every((f) => !f.endpoint || f.sure === false || f.severity !== "critical"));
  });
}

test("an imported function handed the request, whatever its name, makes sign-in 'not sure', not a sure 'no'", () => {
  const root = tmp();
  write(root, "app/api/sum/route.ts", route(`import { check } from "@/lib/check";`, "  await check(req);"));
  const r = analyze(readFolder(root).files);
  assert.equal(r.endpoints[0].answers.signIn, "unsure");
  assert.equal(r.findings[0].sure, false);
});

test("an if that tests something other than the sign-in result doesn't count as stopping the request", () => {
  const root = tmp();
  write(root, "app/api/sum/route.ts", route(`import { getServerSession } from "next-auth";`, "  const session = await getServerSession();\n  const b = await req.clone().json();\n  if (!b.text) return new Response(null, { status: 400 });"));
  assert.equal(analyze(readFolder(root).files).endpoints[0].answers.signIn, "unsure");
});

test("Meterlock's gate counts only when its answer is checked", () => {
  const files = (check) => new Map([["app/api/g/route.ts", `import OpenAI from "openai";\nimport { createGuard, memoryStore } from "meterlock";\nconst guard = createGuard({});\nconst o = new OpenAI();\nexport async function POST(req) {\n  const s = await getServerSession();\n  if (!s) return new Response(null, { status: 401 });\n  const gate = await guard.begin(req, { userId: s.user.id });\n${check}\n  const r = await o.chat.completions.create({ model: gate.body.model, max_tokens: gate.body.max_tokens, messages: [{ role: "system", content: "Help." }, ...gate.body.messages] });\n  return Response.json(r);\n}\n`]]);
  assert.equal(analyze(files("  if (!gate.ok) return gate.response();")).endpoints[0].status, "clear");
  const ignored = analyze(files("  console.log(gate.ok);")).endpoints[0];
  assert.notEqual(ignored.status, "clear");
  assert.equal(ignored.answers.rateLimit, "no");
  assert.equal(ignored.answers.budget, "no");
});

test("a known sign-in check that doesn't stop the request is 'not sure'", () => {
  const root = tmp();
  write(root, "supabase/functions/ask/index.ts", `Deno.serve(async (req) => {\n  const { data } = await supabase.auth.getUser(req.headers.get("Authorization"));\n  console.log(data.user?.id);\n  const { q } = await req.json();\n  return fetch("https://api.openai.com/v1/responses", { method: "POST", body: JSON.stringify({ model: "gpt-4o-mini", input: q, max_output_tokens: 100 }) });\n});\n`);
  assert.equal(analyze(readFolder(root).files).endpoints[0].answers.signIn, "unsure");
});

test("a sign-in check after the paid call doesn't count", () => {
  const root = tmp();
  write(root, "app/api/late/route.ts", `import OpenAI from "openai";\nconst o = new OpenAI();\nexport async function POST(req) {\n  const r = await o.chat.completions.create({ model: "gpt-4o-mini", max_tokens: 10, messages: [] });\n  const s = await getServerSession();\n  if (!s) return new Response(null, { status: 401 });\n  return Response.json(r);\n}\n`);
  assert.equal(analyze(readFolder(root).files).endpoints[0].answers.signIn, "no");
});

test("a paid call in a helper file the route imports is found, and the proxy question is 'not sure'", () => {
  const root = tmp();
  write(root, "lib/ai.ts", `import Anthropic from "@anthropic-ai/sdk";\nconst a = new Anthropic();\nexport async function ask(messages, model) {\n  return a.messages.create({ model, max_tokens: 500, messages });\n}\n`);
  write(root, "app/api/ask/route.ts", `import { ask } from "@/lib/ai";\nexport async function POST(req) {\n  const body = await req.json();\n  return Response.json(await ask(body.messages, body.model));\n}\n`);
  const r = analyze(readFolder(root).files);
  assert.equal(r.endpoints.length, 1);
  assert.equal(r.endpoints[0].via, "lib/ai.ts");
  assert.equal(r.endpoints[0].provider, "anthropic");
  assert.equal(r.endpoints[0].answers.openProxy, "unsure");
  assert.equal(r.findings[0].rule, "public-no-limit");
});

test("Supabase: verify_jwt on its own isn't sign-in", () => {
  const root = tmp();
  write(root, "supabase/config.toml", "[functions.ask]\nverify_jwt = true\n");
  write(root, "supabase/functions/ask/index.ts", `Deno.serve(async (req) => {\n  const { prompt } = await req.json();\n  return fetch("https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent", { method: "POST", body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }] }) });\n});\n`);
  const [e] = analyze(readFolder(root).files).endpoints;
  assert.equal(e.answers.signIn, "no");
  assert.ok(e.notes.some((n) => /verify_jwt \(on by default\) isn't sign-in/.test(n)));
});

test("client code calling a paid API isn't an endpoint; a mention of a provider URL without a request isn't a call", () => {
  const root = tmp();
  write(root, "src/components/Chat.tsx", `export function Chat() { return <a href="https://api.openai.com/docs">docs</a>; }\n`);
  write(root, "app/api/x/route.ts", `export const GET = () => new Response("see api.openai.com");\n`);
  assert.equal(analyze(readFolder(root).files).endpoints.length, 0);
});

test("metered non-AI APIs (SMS) are checked too, without the AI-only questions", () => {
  const root = tmp();
  write(root, "app/api/sms/route.ts", `import twilio from "twilio";\nconst c = twilio(process.env.TWILIO_SID, process.env.TWILIO_TOKEN);\nexport async function POST(req) {\n  const { to } = await req.json();\n  await c.messages.create({ to, from: "+10000000000", body: "Your code" });\n  return new Response("ok");\n}\n`);
  const [e] = analyze(readFolder(root).files).endpoints;
  assert.equal(e.provider, "twilio");
  assert.equal(e.answers.tokenCap, "n/a");
  assert.equal(e.answers.openProxy, "n/a");
});

// ---------- Keys

test("a fake key in a comment (even an unclosed one) isn't reported; one in server code is, by kind only", () => {
  const r = check("hostile");
  const keys = r.findings.filter((f) => f.key);
  assert.equal(keys.length, 0);
  const root = tmp();
  write(root, "supabase/functions/k/index.ts", `const key = "${FAKE_OPENAI}";\nexport {};\n`);
  const k = analyze(readFolder(root).files).findings.find((f) => f.key);
  assert.equal(k.rule, "key-in-code");
  const out = toJson(analyze(readFolder(root).files), "x") + toText(analyze(readFolder(root).files), "x") + toSarif(analyze(readFolder(root).files));
  assert.ok(!out.includes(FAKE_OPENAI), "a key value appeared in the output");
});

test("a key in a test file is listed as low, with a prompt that starts from 'it may be made up'", () => {
  const root = tmp();
  write(root, "supabase/functions/k/index.ts", `const key = "${FAKE_OPENAI}";\nexport {};\n`);
  write(root, "tests/secret-scan.test.ts", `const env = { OPENAI_API_KEY: "${FAKE_OPENAI}" };\nexport {};\n`);
  write(root, "src/lib/__tests__/k.ts", `export const k = "${FAKE_OPENAI}";\n`);
  const keys = analyze(readFolder(root).files).findings.filter((f) => f.key);
  const byFile = Object.fromEntries(keys.map((f) => [f.key.file, f]));
  assert.equal(byFile["supabase/functions/k/index.ts"].severity, "high", "server code keeps its level");
  assert.match(byFile["supabase/functions/k/index.ts"].prompt, /written into this file/);
  for (const f of ["tests/secret-scan.test.ts", "src/lib/__tests__/k.ts"]) {
    assert.equal(byFile[f].severity, "low", f);
    assert.match(byFile[f].title, /test file/);
    assert.match(byFile[f].prompt, /plainly fake/);
  }
});

test("a folder with its own .git (a worktree of another branch) is skipped and listed, not read", () => {
  const root = tmp();
  write(root, "app/api/ok/route.ts", "export async function GET(){ return new Response('ok'); }\n");
  write(root, ".wt-other/.git", "gitdir: /elsewhere\n");
  write(root, ".wt-other/supabase/functions/k/index.ts", `const key = "${FAKE_OPENAI}";\nexport {};\n`);
  const r = readFolder(root);
  assert.deepEqual(r.nested, [".wt-other"]);
  assert.ok(![...r.files.keys()].some((n) => n.startsWith(".wt-other/")));
  assert.equal(r.skipped.length, 0, "a separate checkout doesn't make the answer partial");
  assert.equal(analyze(r.files).findings.filter((f) => f.key).length, 0);
});

// ---------- Hostile folders

test("hostile: links out of the folder and link loops are not followed", (t) => {
  const outside = tmp();
  write(outside, "app/api/leak/route.ts", `export async function POST(req){ const b = await req.json(); return fetch("https://api.openai.com/v1/chat/completions",{method:"POST",body:JSON.stringify(b)}); }\n`);
  const root = tmp();
  write(root, "README.md", "x");
  try {
    fs.symlinkSync(path.join(outside, "app"), path.join(root, "app"), "junction");
    fs.symlinkSync(root, path.join(root, "loop"), "junction");
  } catch (e) {
    t.skip(`can't make links here (${e.code})`);
    return;
  }
  const { files } = readFolder(root);
  assert.equal(files.size, 0);
});

test("hostile: binary, oversized and deeply nested files are skipped and listed", () => {
  const root = tmp();
  write(root, "app/api/a/route.ts", "export const x = 1;\0\0binary");
  write(root, "app/api/b/route.ts", `// big\n${"a".repeat(1024 * 1024 + 10)}`);
  let deep = "d";
  for (let i = 0; i < 45; i++) deep += "/d";
  write(root, `${deep}/x.ts`, "export {}");
  const { files, skipped } = readFolder(root);
  assert.equal(files.size, 0);
  const why = skipped.map((s) => s.why).sort();
  assert.deepEqual(why, ["binary", "over 1 MB", "too deep"]);
  const text = toText(analyze(files, { skipped }), "x");
  assert.match(text, /this answer is partial/);
});

test("hostile: terminal escape codes in a file name are not printed", (t) => {
  const root = tmp();
  const name = "\u001b]52;c;aGk=\u0007\u001b[2Jroute.ts";
  try {
    write(root, `app/api/${name.replace("route.ts", "")}/route.ts`, `import OpenAI from "openai";\nconst o = new OpenAI();\nexport async function POST(req) { const b = await req.json(); return Response.json(await o.chat.completions.create({ ...b })); }\n`);
  } catch (e) {
    t.skip(`this file system refuses such names (${e.code})`);
    return;
  }
  const r = analyze(readFolder(root).files);
  assert.equal(r.endpoints.length, 1);
  const out = toText(r, "x");
  assert.ok(!/[\u0000-\u0008\u000b-\u001f\u007f]/.test(out), "a control character reached the terminal output");
});

test("hostile: terminal escape codes in names and notes never reach the output (in memory, so it runs on every system)", () => {
  const evil = "\u001b]52;c;aGk=\u0007\u001b[2J\u202e";
  const r = analyze(new Map([[`app/api/${evil}/route.ts`, `import OpenAI from "openai";\nimport { x } from "${evil}";\nconst o = new OpenAI();\nexport async function POST(req) { await x(req); const b = await req.json(); return Response.json(await o.chat.completions.create({ ...b })); }\n`]]));
  assert.equal(r.endpoints.length, 1);
  for (const out of [toText(r, evil), toText(r, "x", { prompts: false })]) assert.ok(!/[\u0000-\u0008\u000b-\u001f\u007f\u202e]/.test(out), "a control character reached the terminal output");
});

test("hostile: inputs built to make regexes slow finish quickly", () => {
  const files = new Map([
    ["app/api/a/route.ts", `import OpenAI from "openai"; const o = new OpenAI(); export async function POST(req) { ${"if (".repeat(20000)} const { a } = await req.json(); return o.chat.completions.create({ model: ${"(".repeat(5000)}a, max_tokens: ${"9".repeat(50000)} }); }`],
    ["supabase/functions/b/index.ts", `Deno.serve(async (req) => { const x = await req.json(); ${"const {".repeat(3000)} return fetch("https://api.openai.com/" + "${"a ".repeat(200000)}"); });`],
    ["src/c.ts", `${"sk-proj-".repeat(30000)} ${"/*".repeat(20000)} ${"`${".repeat(20000)}`],
  ]);
  const t0 = performance.now();
  analyze(files);
  const ms = performance.now() - t0;
  assert.ok(ms < 5000, `took ${ms} ms`);
});

test("stripComments keeps positions and leaves strings alone", () => {
  const src = `const a = "// not a comment"; // gone\nconst b = '/* no */'; /* gone\nstill gone */ const c = 1;`;
  const out = stripComments(src);
  assert.equal(out.length, src.length);
  assert.ok(out.includes('"// not a comment"'));
  assert.ok(out.includes("'/* no */'"));
  assert.ok(!out.includes("gone"));
  assert.equal(out.split("\n").length, src.split("\n").length);
});

// ---------- Deterministic output

test("same project, same bytes: file order and repeat runs don't change the output", () => {
  const { files } = readFolder(fixture("lovable-edge"));
  const reversed = new Map([...files].reverse());
  const a = toJson(analyze(files), "f"), b = toJson(analyze(reversed), "f"), c = toJson(analyze(files), "f");
  assert.equal(a, b);
  assert.equal(a, c);
  assert.equal(toSarif(analyze(files)), toSarif(analyze(reversed)));
  assert.equal(toText(analyze(files), "f"), toText(analyze(reversed), "f"));
});

test("CLI output has no absolute paths, times or backslashes", () => {
  for (const flag of ["--json", "--sarif", "--no-prompts"]) {
    const r = run(["check", "fixtures/lovable-edge", flag]);
    assert.ok(!r.stdout.includes(pkg), "absolute path in output");
    assert.ok(!r.stdout.includes(path.join("supabase", "functions")) || path.sep === "/", "backslash path in output");
    assert.ok(!/\d{4}-\d{2}-\d{2}T\d{2}:/.test(r.stdout), "a timestamp in output");
  }
  assert.equal(run(["check", "fixtures/lovable-edge", "--json"]).stdout, run(["check", "fixtures/lovable-edge", "--json"]).stdout);
});

// ---------- CLI

test("CLI exit codes: 1 at or above --fail-on, 0 below, not-sure only with --strict, 2 on bad usage", () => {
  assert.equal(run(["check", "fixtures/lovable-edge"]).status, 1);
  assert.equal(run(["check", "fixtures/protected"]).status, 0);
  assert.equal(run(["check", "fixtures/next-auth-no-limit"]).status, 0);
  assert.equal(run(["check", "fixtures/next-auth-no-limit", "--fail-on", "medium"]).status, 1);
  assert.equal(run(["check", "fixtures/lovable-edge", "--fail-on", "never"]).status, 0);
  assert.equal(run(["check", "fixtures/hidden-auth"]).status, 0);
  assert.equal(run(["check", "fixtures/hidden-auth", "--strict"]).status, 1);
  assert.equal(run(["check", "fixtures/does-not-exist"]).status, 2);
  assert.equal(run(["check", "--fail-on", "sometimes"]).status, 2);
  assert.equal(run(["frobnicate"]).status, 2);
  assert.equal(run(["--version"]).stdout.trim(), "0.1.0");
});

test("SARIF is 2.1.0 with one result per finding and the fix prompt attached", () => {
  const r = run(["check", "fixtures/lovable-edge", "--sarif"]);
  const s = JSON.parse(r.stdout);
  assert.equal(s.version, "2.1.0");
  const run0 = s.runs[0];
  assert.equal(run0.tool.driver.name, "Meterlock");
  assert.equal(run0.results.length, 4);
  const ids = new Set(run0.tool.driver.rules.map((x) => x.id));
  for (const res of run0.results) {
    assert.ok(ids.has(res.ruleId));
    assert.ok(res.properties.fixPrompt.length > 50);
    assert.ok(res.locations[0].physicalLocation.region.startLine >= 1);
  }
  assert.equal(run0.results.find((x) => x.ruleId === "meterlock/open-proxy-no-limit").level, "error");
});

test("terminal output on the Lovable fixture starts with the critical findings and a fix prompt", () => {
  const r = run(["check", "fixtures/lovable-edge"]);
  assert.match(r.stdout, /^Meterlock 0\.1\.0: 1 paid API call found in 3 files/);
  assert.match(r.stdout, /CRITICAL  An open proxy to your OpenAI key with no limit/);
  assert.match(r.stdout, /Fix: paste this into your coding agent:/);
  assert.match(r.stdout, /the Meterlock middleware if this project has a copy/);
  assert.ok(!/npm (?:i|install) @priberry/.test(r.stdout));
});

test("the check never runs project code: a project whose files would write a marker if run leaves none", () => {
  const root = tmp();
  const marker = path.join(root, "ran.txt");
  const evil = `import fs from "node:fs"; fs.writeFileSync(${JSON.stringify(marker)}, "ran");\nexport async function POST(req) { const b = await req.json(); return fetch("https://api.openai.com/v1/chat/completions", { method: "POST", body: JSON.stringify(b) }); }\n`;
  write(root, "app/api/x/route.ts", evil);
  write(root, "app/api/y/route.mjs", evil);
  write(root, "meterlock.config.mjs", evil);
  write(root, "package.json", JSON.stringify({ scripts: { preinstall: `node -e "require('fs').writeFileSync('${marker.replace(/\\/g, "/")}','x')"` } }));
  assert.equal(run(["check", root]).status, 1);
  assert.equal(fs.existsSync(marker), false);
});
