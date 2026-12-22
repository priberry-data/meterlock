// Runs the tests with a throwaway HOME, so nothing a test does can touch the real one (~/.gitconfig and the like).
// Works the same on Mac, Windows and Linux: no shell env prefixes, and an explicit file list (Node 20 has no --test glob).
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const testDir = path.join(here, "..", "test");
const files = fs.readdirSync(testDir).filter((f) => f.endsWith(".test.mjs")).sort().map((f) => path.join(testDir, f));
const home = fs.mkdtempSync(path.join(os.tmpdir(), "meterlock-home-"));
for (const d of ["config", "data", "cache", "state"]) fs.mkdirSync(path.join(home, d));
const gitconfig = path.join(home, "gitconfig");
fs.writeFileSync(gitconfig, "");
const env = {
  ...process.env,
  HOME: home,
  USERPROFILE: home,
  XDG_CONFIG_HOME: path.join(home, "config"),
  XDG_DATA_HOME: path.join(home, "data"),
  XDG_CACHE_HOME: path.join(home, "cache"),
  XDG_STATE_HOME: path.join(home, "state"),
  GIT_CONFIG_GLOBAL: gitconfig,
  GIT_CONFIG_NOSYSTEM: "1",
  METERLOCK_TEST_HOME: home,
};
const r = spawnSync(process.execPath, ["--test", ...files], { stdio: "inherit", env });
fs.rmSync(home, { recursive: true, force: true });
process.exit(r.status ?? 1);
