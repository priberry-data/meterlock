import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { readFolder, LIMITS } from "../src/check/read.mjs";
import { findGit } from "../src/check/git-ignored.mjs";

const bin = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "bin", "meterlock.mjs");
const tmp = () => fs.realpathSync(fs.mkdtempSync(path.join(process.env.METERLOCK_TEST_HOME ?? os.tmpdir(), "bg-git-")));
const write = (root, rel, text) => {
  const p = path.join(root, ...rel.split("/"));
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, text);
};
const git = (root, ...args) => spawnSync("git", ["-C", root, "-c", "user.name=T", "-c", "user.email=t@example.test", ...args], { encoding: "utf8" });
const noGit = spawnSync("git", ["--version"]).status !== 0 && "git isn't installed here";
const OPEN = `export async function POST(req) { const b = await req.json(); return fetch("https://api.openai.com/v1/chat/completions", { method: "POST", body: JSON.stringify(b) }); }\n`;

function repo() {
  const root = tmp();
  assert.equal(git(root, "init", "-q").status, 0);
  write(root, ".gitignore", "scratch/\n*.gen.ts\n.env*\n");
  write(root, "app/api/live/route.ts", OPEN);
  write(root, "app/api/new/route.ts", OPEN); // untracked, not ignored
  write(root, "scratch/app/api/old/route.ts", OPEN);
  write(root, "scratch/kept.ts", "export const kept = 1;\n"); // committed although its folder is ignored
  write(root, "lib/a.gen.ts", "export const a = 1;\n");
  write(root, "lib/b.gen.ts", "export const b = 1;\n"); // committed although ignored
  write(root, ".env.ts", "export const k = 1;\n");
  assert.equal(git(root, "add", "-f", ".gitignore", "app/api/live/route.ts", "scratch/kept.ts", "lib/b.gen.ts").status, 0);
  assert.equal(git(root, "commit", "-qm", "x").status, 0);
  return root;
}

test("files git ignores are skipped and counted; committed and new files are read", { skip: noGit }, () => {
  const root = repo();
  const r = readFolder(root);
  assert.deepEqual([...r.files.keys()].sort(), ["app/api/live/route.ts", "app/api/new/route.ts", "lib/b.gen.ts", "scratch/kept.ts"]);
  assert.equal(r.ignored, 2);
  assert.equal(r.skipped.length, 0, "ignored files don't make the answer partial");
  const cli = spawnSync(process.execPath, [bin, "check", root, "--json"], { encoding: "utf8" });
  assert.match(cli.stderr, /Skipped 2 code files that git ignores/);
  assert.equal(JSON.parse(cli.stdout).summary.endpoints, 2);
});

test("without git, or outside a repository, everything is read as before", () => {
  const root = tmp();
  write(root, ".gitignore", "scratch/\n");
  write(root, "scratch/a.ts", "export {};\n");
  assert.deepEqual([...readFolder(root).files.keys()], ["scratch/a.ts"]);
  if (noGit) return;
  const inRepo = repo();
  const r = readFolder(inRepo, LIMITS, { env: { PATH: "" } });
  assert.equal(r.files.size, 6);
  assert.equal(r.ignored, 0);
});

test("a folder that is itself ignored by the repository above it is read when named", { skip: noGit }, () => {
  const root = repo();
  write(root, "alone/.gitignore", "*\n");
  write(root, "alone/x.ts", "export {};\n");
  git(root, "config", "core.excludesFile", "");
  write(root, ".gitignore", "alone/\n");
  assert.deepEqual([...readFolder(path.join(root, "alone")).files.keys()], ["x.ts"]);
});

test("settings in the checked repository can't run a program", { skip: noGit || (process.platform === "win32" && "needs a shell script") }, () => {
  const root = repo();
  const marker = path.join(tmp(), "ran");
  const trap = path.join(root, "trap.sh");
  fs.writeFileSync(trap, `#!/bin/sh\necho ran >> "${marker}"\n`, { mode: 0o755 });
  const hooks = path.join(root, "hooks");
  fs.mkdirSync(hooks);
  for (const h of ["post-index-change", "fsmonitor-watchman", "post-checkout"]) fs.copyFileSync(trap, path.join(hooks, h));
  for (const [k, v] of [["core.fsmonitor", trap], ["core.hooksPath", hooks], ["core.pager", trap], ["pager.ls-files", trap], ["core.sshCommand", trap], ["alias.ls-files", `!${trap}`]]) assert.equal(git(root, "config", k, v).status, 0);
  // The trap works: the same listing without Meterlock's settings runs it.
  spawnSync("git", ["-C", root, "ls-files", "--others", "--ignored", "--exclude-standard"]);
  assert.ok(fs.existsSync(marker), "the trap should fire for a plain git command");
  fs.rmSync(marker);
  const index = fs.readFileSync(path.join(root, ".git", "index"));
  const r = readFolder(root);
  assert.equal(r.ignored, 2, "git was used");
  assert.equal(fs.existsSync(marker), false, "a program from the repository's settings ran");
  assert.deepEqual(fs.readFileSync(path.join(root, ".git", "index")), index, "the repository was written to");
});

test("a git planted in the checked folder, or a relative PATH entry, is never used", { skip: process.platform === "win32" && "uses a shell script" }, () => {
  const root = tmp();
  const marker = path.join(tmp(), "ran");
  write(root, "node_modules/.bin/git", `#!/bin/sh\necho ran > "${marker}"\n`);
  fs.chmodSync(path.join(root, "node_modules/.bin/git"), 0o755);
  const PATH = [path.join(root, "node_modules", ".bin"), ".", "node_modules/.bin"].join(path.delimiter);
  assert.equal(findGit(root, { PATH }), null);
  readFolder(root, LIMITS, { env: { PATH } });
  assert.equal(fs.existsSync(marker), false);
});
