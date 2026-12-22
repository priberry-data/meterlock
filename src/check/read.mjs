// Reads a project folder into a Map of POSIX path -> text for analyze(). Read only: it never runs anything.
// Links (symlinks, junctions) are never followed, so a link can't pull in files from outside the folder or loop.
// Big files, binary files and folders past the caps are skipped and listed, so a partial read is never shown as clean.
// In a git repository, files git ignores are left out and counted; committed files are always read.
import fs from "node:fs";
import path from "node:path";
import { gitIgnored } from "./git-ignored.mjs";

const SKIP_DIRS = new Set(["node_modules", ".git", ".next", ".nuxt", ".svelte-kit", ".output", ".vercel", ".netlify", ".wrangler", "dist", "build", "out", "coverage", ".turbo", ".cache", "vendor", "__pycache__", ".venv", "venv", ".expo", "ios", "android", "Pods", ".claude", "worktrees"]);
const READ = /\.(m?[jt]sx?|cjs|cts|vue|svelte|astro|html?)$|(^|\/)supabase\/config\.toml$/;
export const LIMITS = Object.freeze({ maxFiles: 20_000, maxBytes: 1024 * 1024, maxDepth: 40 });

export function readFolder(root, limits = LIMITS, gitOptions = {}) {
  const real = fs.realpathSync(root);
  if (!fs.statSync(real).isDirectory()) throw new Error("not a folder");
  const files = new Map();
  const skipped = [];
  const nested = [];
  const ignore = gitIgnored(real, gitOptions);
  let count = 0, ignored = 0;
  // inIgnored: inside a folder git ignores. Its files are only counted, never opened.
  const walk = (dir, rel, depth, inIgnored) => {
    if (inIgnored && (depth > limits.maxDepth || ignored >= limits.maxFiles)) return;
    if (depth > limits.maxDepth) { skipped.push({ path: rel, why: "too deep" }); return; }
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      if (!inIgnored) skipped.push({ path: rel || ".", why: "can't be read" });
      return;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const ent of entries) {
      const r = rel ? `${rel}/${ent.name}` : ent.name;
      if (ent.isSymbolicLink()) continue;
      if (ent.isDirectory()) {
        if (SKIP_DIRS.has(ent.name)) continue;
        // A folder with its own .git (a git worktree of another branch, or a nested repository) is a separate
        // project: listed, not read, so another branch's code never shows up as this project's.
        if (fs.existsSync(path.join(dir, ent.name, ".git"))) { nested.push(r); continue; }
        walk(path.join(dir, ent.name), r, depth + 1, inIgnored || !!ignore?.dirs.has(r));
        continue;
      }
      if (!ent.isFile() || !READ.test(r) || /(^|\/)\.env/.test(r)) continue;
      if (inIgnored || ignore?.files.has(r)) { ignored++; continue; }
      if (++count > limits.maxFiles) { if (count === limits.maxFiles + 1) skipped.push({ path: r, why: "past the file cap" }); continue; }
      const full = path.join(dir, ent.name);
      let st;
      try {
        st = fs.lstatSync(full);
      } catch {
        skipped.push({ path: r, why: "can't be read" });
        continue;
      }
      if (!st.isFile()) continue;
      if (st.size > limits.maxBytes) { skipped.push({ path: r, why: "over 1 MB" }); continue; }
      let buf;
      try {
        buf = fs.readFileSync(full);
      } catch {
        skipped.push({ path: r, why: "can't be read" });
        continue;
      }
      if (buf.includes(0)) { skipped.push({ path: r, why: "binary" }); continue; }
      files.set(r, buf.toString("utf8"));
    }
  };
  walk(real, "", 0, false);
  return { files, skipped, nested, ignored };
}
