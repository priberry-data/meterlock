// The project as a whole: each file's shape (read once, when needed), what it imports and exports, and who imports it.
import { nuxtUtils } from "./frameworks.mjs";
import { Structure } from "./structure.mjs";

export const esc = (s) => s.replace(/[$.*+?^${}()|[\]\\]/g, "\\$&");
const EXTS = ["", ".ts", ".tsx", ".js", ".mjs", ".jsx", ".cjs", ".mts", ".cts", "/index.ts", "/index.tsx", "/index.js", "/index.mjs"];

function posixJoin(dir, rel) {
  const out = dir ? dir.split("/") : [];
  for (const seg of rel.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") out.pop();
    else out.push(seg);
  }
  return out.join("/");
}

/** The project file an import points at, or null: a package, or a file that isn't there. */
export function resolveLocal(from, spec, files) {
  const dir = from.split("/").slice(0, -1);
  const bases = [];
  if (spec.startsWith(".")) bases.push(posixJoin(dir.join("/"), spec));
  else {
    // $lib is SvelteKit's name for src/lib, and ~~/ is Nuxt's for the root.
    const m = /^(?:[@~]\/|~~\/|#)(.*)$/.exec(spec) ?? /^\$(lib(?:\/.*)?)$/.exec(spec);
    if (!m) return null;
    const base = posixJoin("", m[1]);
    bases.push(base, `src/${base}`);
    // In a repository with several apps, @/ is the root (or src/) of the app the file is in.
    for (let k = Math.min(dir.length, 12); k > 0; k--) { const d = dir.slice(0, k).join("/"); bases.push(`${d}/${base}`, `${d}/src/${base}`); }
  }
  for (const b of bases) {
    for (const ext of EXTS) if (files.has(b + ext)) return b + ext;
    // TypeScript written for ES modules imports ./x.js when the file on disk is x.ts.
    const js = /^(.*)\.([mc]?)jsx?$/.exec(b);
    if (js) for (const ext of [`.${js[2]}ts`, ".ts", ".tsx"]) if (files.has(js[1] + ext)) return js[1] + ext;
  }
  return null;
}

/** Local name -> { spec, imported }. imported is the name in the other file, "default" or "*". */
export function importsOf(s) {
  const names = new Map();
  const { code, bare } = s;
  for (const m of code.matchAll(/\bimport\s+(?!type\b)([\w$*{},\s]+?)\s+from\s+["']([^"']+)["']/g)) {
    if (bare[m.index] !== "i") continue;
    const braces = /\{([^}]*)\}/.exec(m[1]);
    for (const part of m[1].replace(/\{[^}]*\}/, "").split(",")) {
      const p = part.trim();
      const ns = /^\*\s+as\s+([\w$]+)$/.exec(p);
      if (ns) names.set(ns[1], { spec: m[2], imported: "*" });
      else if (/^[\w$]+$/.test(p)) names.set(p, { spec: m[2], imported: "default" });
    }
    if (braces) for (const part of braces[1].split(",")) {
      const p = /^(?:([\w$]+)\s+as\s+)?([\w$]+)$/.exec(part.trim());
      if (p) names.set(p[2], { spec: m[2], imported: p[1] ?? p[2] });
    }
  }
  for (const m of code.matchAll(/\b(?:const|let|var)\s+(\{[^}]{0,400}\}|[\w$]+)\s*=\s*(?:\(\s*)?(?:await\s+import|require)\s*\(\s*["']([^"']+)["']\s*\)(\s*\)?\s*\.\s*default\b)?/g)) {
    if (bare[m.index] === " ") continue;
    if (m[1][0] !== "{") { names.set(m[1], { spec: m[2], imported: m[3] ? "default" : "*" }); continue; }
    for (const part of m[1].slice(1, -1).split(",")) {
      const [a, b] = part.split(":").map((x) => x.trim());
      if (a && /^[\w$]+$/.test(b ?? a)) names.set(b ?? a, { spec: m[2], imported: a });
    }
  }
  return names;
}

export class Project {
  constructor(files, names) {
    this.files = files;
    this.names = names;
    this.shapes = new Map();
    this.importCache = new Map();
    this.memo = new Map();
  }

  #once(key, make) {
    if (!this.memo.has(key)) this.memo.set(key, make());
    return this.memo.get(key);
  }

  s(name) {
    if (!this.shapes.has(name)) this.shapes.set(name, new Structure(this.files.get(name)));
    return this.shapes.get(name);
  }
  resolve(from, spec) { return resolveLocal(from, spec, this.files); }
  /** Local name -> { spec, imported, target }, where target is a project file or null. */
  imports(name) {
    if (!this.importCache.has(name)) {
      const m = importsOf(this.s(name));
      for (const v of m.values()) v.target = resolveLocal(name, v.spec, this.files);
      for (const [n, v] of this.#auto(name)) if (!m.has(n)) m.set(n, { spec: v.target, imported: v.imported, target: v.target });
      this.importCache.set(name, m);
    }
    return this.importCache.get(name);
  }

  // Names a Nuxt server file uses from server/utils without importing them.
  #auto(name) {
    const all = this.#once("nuxt utils", () => nuxtUtils(this.files, this.names));
    const app = all.size ? /^(.*?)server\//.exec(name)?.[1] : undefined;
    const map = app === undefined ? null : all.get(app);
    if (!map) return [];
    return this.#once(`auto\n${name}`, () => {
      const { bare } = this.s(name);
      const used = new Set([...bare.matchAll(/(?<![\w$.])([A-Za-z_$][\w$]*)(?=\s*[(.])/g)].map((m) => m[1]));
      const own = (n) => new RegExp(String.raw`\b(?:function\s*\*?|const|let|var|class)\s+${esc(n)}(?![\w$])`).test(bare);
      return [...map].filter(([n, v]) => v.target !== name && used.has(n) && !own(n));
    });
  }

  // target file -> the files that import it, from a quick read of every import line.
  #reverse() {
    if (this.reverse) return this.reverse;
    const rev = (this.reverse = new Map());
    for (const n of this.names) {
      const text = this.files.get(n);
      for (const m of text.matchAll(/\b(from|import|require)\s{0,20}\(?\s{0,20}["']([^"'\n]{1,300})["']/g)) {
        const t = resolveLocal(n, m[2], this.files);
        if (!t || t === n) continue;
        if (!rev.has(t)) rev.set(t, new Set());
        rev.get(t).add(n);
      }
      for (const [, v] of this.#auto(n)) { if (!rev.has(v.target)) rev.set(v.target, new Set()); rev.get(v.target).add(n); }
    }
    return rev;
  }

  /** Files that import `file`, straight or through an index file that passes it on. */
  importers(file, depth = 0, seen = new Set([file])) {
    const out = [];
    for (const g of this.#reverse().get(file) ?? []) {
      if (seen.has(g)) continue;
      seen.add(g);
      out.push(g);
      if (depth < 3 && this.#passesOn(g, file)) out.push(...this.importers(g, depth + 1, seen));
    }
    return out;
  }
  #passesOn(g, file) { return this.#once(`passes\n${g}\n${file}`, () => this.#readPassesOn(g, file)); }
  #readPassesOn(g, file) {
    const text = this.files.get(g);
    for (const m of text.matchAll(/\bexport\s+(?:type\s+)?(?:\*(?:\s+as\s+[\w$]+)?|\{[^}]{0,2000}\})\s*from\s*["']([^"'\n]{1,300})["']/g)) if (resolveLocal(g, m[1], this.files) === file) return true;
    // import x from "./x"; export { x }
    if (/\bexport\s*\{/.test(text)) for (const [local, v] of this.imports(g)) if (v.target === file && this.exportedAs(g, local).length) return true;
    return false;
  }
  /** Names in g that come from `file`: local -> the name it was exported under. */
  namesFrom(g, file) {
    const out = new Map();
    for (const [local, v] of this.imports(g)) {
      if (!v.target) continue;
      if (v.target === file || this.leadsTo(v.target, file)) out.set(local, v.imported);
    }
    return out;
  }
  leadsTo(g, file, depth = 0) { return g === file || this.#once(`leads\n${g}\n${file}\n${depth}`, () => this.#readLeadsTo(g, file, depth)); }
  #readLeadsTo(g, file, depth) {
    if (g === file) return true;
    if (depth > 3) return false;
    for (const up of this.#reverse().get(file) ?? []) if (up !== file && this.#passesOn(up, file) && this.leadsTo(g, up, depth + 1)) return true;
    return false;
  }

  /** The names a top-level name is exported under. */
  exportedAs(file, name) { return this.#once(`exports\n${file}\n${name}`, () => this.#readExportedAs(file, name)); }
  #readExportedAs(file, name) {
    const { bare } = this.s(file);
    const n = esc(name);
    const out = new Set();
    if (new RegExp(String.raw`\bexport\s+(?:async\s+)?(?:function\s*\*?|const|let|var|class|abstract\s+class)\s+${n}(?![\w$])`).test(bare)) out.add(name);
    if (new RegExp(String.raw`\bexport\s+default\s+(?:async\s+)?(?:(?:function\s*\*?|class)\s+)?${n}(?![\w$(.])`).test(bare) || new RegExp(String.raw`\bexport\s+default\s+(?:async\s+)?function\s*\*?\s*${n}\s*\(`).test(bare)) out.add("default");
    for (const m of bare.matchAll(/\bexport\s*\{([^}]{0,4000})\}/g)) for (const part of m[1].split(",")) {
      const p = /^([\w$]+)(?:\s+as\s+([\w$]+))?$/.exec(part.trim());
      if (p && p[1] === name) out.add(p[2] ?? name);
    }
    for (const m of bare.matchAll(/\b(?:module\.exports|export\s+default)\s*=?\s*\{([^{}]{0,4000})\}/g)) for (const part of m[1].split(",")) {
      const p = /^([\w$]+)(?:\s*:\s*([\w$]+))?$/.exec(part.trim());
      if (p && (p[2] ?? p[1]) === name) out.add(p[1]);
    }
    if (new RegExp(String.raw`\bmodule\.exports\s*=\s*(?:new\s+)?${n}(?![\w$.])`).test(bare)) out.add("default");
    for (const m of bare.matchAll(new RegExp(String.raw`\b(?:module\.)?exports\.([\w$]+)\s*=\s*${n}(?![\w$.(])`, "g"))) out.add(m[1]);
    return [...out];
  }

  /** The function or variable an imported or local name stands for: { file, s, fn } or { file, s, init } or null. */
  definition(file, name, at, depth = 0) {
    const s = this.s(file);
    const imp = this.imports(file).get(name);
    if (!imp) {
      const fn = s.functions.find((f) => f.name === name && f.how !== "method" && f.how !== "prop");
      if (fn) return { file, s, fn };
      const d = s.declOf(name, at ?? s.bare.length);
      return d?.init ? { file, s, init: d.init } : null;
    }
    if (!imp.target || depth > 3) return null;
    const t = this.s(imp.target);
    if (imp.imported === "default" || imp.imported === "*") {
      const fn = t.functions.find((f) => f.isDefault);
      if (fn) return { file: imp.target, s: t, fn };
      const m = /\b(?:export\s+default|module\.exports\s*=)\s*([\w$]+)\s*(?:;|\n|$)/.exec(t.bare);
      return m ? this.definition(imp.target, m[1], undefined, depth + 1) : { file: imp.target, s: t };
    }
    const fn = t.functions.find((f) => (f.exportedAs ?? f.name) === imp.imported && f.how !== "method");
    if (fn) return { file: imp.target, s: t, fn };
    const d = t.declOf(imp.imported, t.bare.length);
    if (d?.init) return { file: imp.target, s: t, init: d.init };
    const re = new RegExp(String.raw`\bexport\s*(?:\*|\{[^}]{0,2000}\b${esc(imp.imported)}\b[^}]{0,2000}\})\s*from\s*["']([^"']+)["']`).exec(t.code);
    const next = re && resolveLocal(imp.target, re[1], this.files);
    if (next) {
      const u = this.s(next), f = u.functions.find((x) => x.name === imp.imported);
      if (f) return { file: next, s: u, fn: f };
    }
    return { file: imp.target, s: t };
  }
}
