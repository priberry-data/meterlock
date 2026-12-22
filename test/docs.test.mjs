import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const pkg = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const BANNED = /\b(safe|safely|secure|secured|guaranteed?|certified)\b/i;

test("docs, fix prompts and CLI output never say safe, secure, guaranteed or certified", () => {
  const texts = { "README.md": "", "THREAT-MODEL.md": "", "fixtures/README.md": "" };
  for (const f of Object.keys(texts)) texts[f] = fs.readFileSync(path.join(pkg, f), "utf8");
  for (const dir of fs.readdirSync(path.join(pkg, "fixtures"), { withFileTypes: true }).filter((d) => d.isDirectory())) {
    for (const flag of ["--json", "--no-prompts"]) {
      const r = spawnSync(process.execPath, [path.join(pkg, "bin", "meterlock.mjs"), "check", path.join("fixtures", dir.name), flag], { cwd: pkg, encoding: "utf8" });
      texts[`output ${dir.name} ${flag}`] = r.stdout;
    }
  }
  texts.help = spawnSync(process.execPath, [path.join(pkg, "bin", "meterlock.mjs"), "--help"], { encoding: "utf8" }).stdout;
  for (const [name, text] of Object.entries(texts)) {
    const m = BANNED.exec(text);
    assert.equal(m, null, `${name} says "${m?.[0]}"`);
  }
});

test("every fixture key is marked FAKE", () => {
  const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]));
  for (const f of walk(path.join(pkg, "fixtures"))) {
    const text = fs.readFileSync(f, "utf8");
    for (const m of text.matchAll(/\b(?:sk-(?:proj|ant|or)-[\w-]+|AIza[\w-]{35}|gsk_\w+)/g)) assert.match(m[0], /METERLOCKFAKE/, `${f}: ${m[0].slice(0, 12)}...`);
  }
});
