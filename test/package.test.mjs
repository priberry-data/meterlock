import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as middleware from "../src/middleware/index.mjs";
import { VERSION } from "../src/check/report.mjs";

const pkg = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const manifest = JSON.parse(fs.readFileSync(path.join(pkg, "package.json"), "utf8"));
const types = fs.readFileSync(path.join(pkg, "src", "middleware", "index.d.mts"), "utf8");

test("the types name exactly what the middleware exports", () => {
  const typed = [...types.matchAll(/^export (?:function|class|const) (\w+)/gm)].map((m) => m[1]).sort();
  assert.deepEqual(typed, Object.keys(middleware).sort());
});

test("the types list every option the middleware documents", () => {
  const source = fs.readFileSync(path.join(pkg, "src", "middleware", "index.mjs"), "utf8");
  const doc = source.slice(source.indexOf(" * Options"), source.indexOf("export function createGuard"));
  const documented = [...doc.matchAll(/^ \* {3}(\w+) /gm)].map((m) => m[1]);
  assert.ok(documented.length >= 14, `found ${documented.length}`);
  const block = types.slice(types.indexOf("interface GuardOptions"), types.indexOf("export interface Usage"));
  for (const name of documented) assert.match(block, new RegExp(`^  ${name}\\??:`, "m"), name);
});

test("every file the package points at exists, and the version matches", () => {
  const targets = [...Object.values(manifest.bin), manifest.types, ...Object.values(manifest.exports).flatMap((e) => (typeof e === "string" ? [e] : Object.values(e)))];
  for (const f of [...targets, ...manifest.files, "LICENSE"]) assert.ok(fs.existsSync(path.join(pkg, f)), f);
  assert.equal(manifest.version, VERSION);
});

test("a missing folder and a folder with no code are errors, never a clean result", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "meterlock-empty-"));
  fs.writeFileSync(path.join(dir, "notes.txt"), "no code here");
  for (const folder of [dir, path.join(dir, "mistyped")]) for (const flags of [[], ["--json"], ["--fail-on", "never"]]) {
    const r = spawnSync(process.execPath, [path.join(pkg, "bin", "meterlock.mjs"), "check", folder, ...flags], { encoding: "utf8" });
    assert.equal(r.status, 2, `${folder} ${flags}`);
    assert.equal(r.stdout, "");
    assert.match(r.stderr, /nothing was checked|Can't read/);
  }
});
