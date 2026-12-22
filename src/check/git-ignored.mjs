// Asks git which paths it ignores, so `check` can leave them out. git lists untracked, ignored paths only, so a
// committed file is never in the answer. Any problem (no git, not a repository, a refusal, a timeout) gives null, and
// the folder is read as if git weren't there.
//
// The folder being checked may be a stranger's, and its .git/config is theirs too. So: no shell, no git found inside
// the folder (or through a relative PATH entry), a timeout, the settings that can start a program turned off on the
// command line (which beats the repository's config), and GIT_* variables from outside dropped.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const KEEP = new Set(["GIT_CONFIG_GLOBAL", "GIT_CONFIG_SYSTEM", "GIT_CONFIG_NOSYSTEM"]);
export const GIT_ARGS = Object.freeze([
  "--no-pager",
  "-c", "core.fsmonitor=false",
  "-c", `core.hooksPath=${process.platform === "win32" ? "NUL" : "/dev/null"}`,
  "-c", "core.untrackedCache=false",
]);

const inside = (root, p) => {
  const rel = path.relative(root, p);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
};

export function findGit(root, env = process.env) {
  const exe = process.platform === "win32" ? "git.exe" : "git";
  const PATH = env[Object.keys(env).find((k) => k.toUpperCase() === "PATH") ?? "PATH"] ?? "";
  for (const dir of PATH.split(path.delimiter)) {
    if (!dir || !path.isAbsolute(dir)) continue;
    try {
      const real = fs.realpathSync(path.join(dir, exe));
      if (inside(root, path.resolve(dir)) || inside(root, fs.realpathSync(dir)) || inside(root, real) || !fs.statSync(real).isFile()) continue;
      return path.join(dir, exe);
    } catch { /* not here */ }
  }
  return null;
}

/** root: the real path of the folder. Returns { files: Set, dirs: Set } of POSIX paths relative to root, or null. */
export function gitIgnored(root, { env = process.env, timeoutMs = 20_000 } = {}) {
  const git = findGit(root, env);
  if (!git) return null;
  const clean = {};
  for (const [k, v] of Object.entries(env)) if (!/^GIT_/i.test(k) || KEEP.has(k)) clean[k] = v;
  Object.assign(clean, { GIT_OPTIONAL_LOCKS: "0", GIT_NO_LAZY_FETCH: "1", GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" });
  let out;
  try {
    out = execFileSync(git, [...GIT_ARGS, "-C", root, "ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--directory"], {
      env: clean, encoding: "utf8", timeout: timeoutMs, killSignal: "SIGKILL", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"], windowsHide: true, shell: false,
    });
  } catch {
    return null;
  }
  const files = new Set(), dirs = new Set();
  for (const p of out.split("\0")) {
    if (!p) continue;
    // The folder itself is ignored by a repository above it. It was named on purpose, so read it.
    if (p === "./") return null;
    if (p.endsWith("/")) dirs.add(p.slice(0, -1));
    else files.add(p);
  }
  return { files, dirs };
}
