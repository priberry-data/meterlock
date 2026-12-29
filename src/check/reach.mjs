// How a request gets to a paid call: from the call back through the functions that lead to it, across files, to a
// route. Each way in is a list of hops, outermost first; the code of each hop that runs before the next one is where a
// sign-in check or a limit can be.
import { REMIX, SVELTE, TAN_FN, TAN_ROUTE, frameworkCall, frameworkExport, frameworkKind, svelteAction, usesRemix } from "./frameworks.mjs";
import { esc } from "./project.mjs";

// Bounds on the search, far past real code. A search that stops at one says so (cut), and the answer is "not sure".
const FETCH_KINDS = ["Cloudflare Worker", "Server route", "Vercel function", "Netlify function", "Supabase edge function"];
const MAX_HOPS = 12, MAX_WAYS = 400, MAX_STEPS = 5000, MAX_SITES = 1000, MAX_MOUNTS = 50;

export function serverKind(name, code) {
  if (/(^|\/)supabase\/functions\/(?!_)[^/]+\/index\.[mc]?[jt]sx?$/.test(name)) return "Supabase edge function";
  if (/(^|\/)app\/(?:.*\/)?route\.[mc]?[jt]sx?$/.test(name)) return "Next.js route handler";
  if (/(^|\/)pages\/api\//.test(name)) return "Next.js API route";
  if (/(^|\/)netlify\/(?:edge-)?functions\//.test(name)) return "Netlify function";
  if (/^api\/[^]+\.[mc]?[jt]s$/.test(name)) return "Vercel function";
  if (/(^|\/)functions\//.test(name) && !/(^|\/)supabase\//.test(name) && /\bexport\s+(?:async\s+)?(?:function|const)\s+onRequest/.test(code)) return "Cloudflare Pages function";
  if (/^[ \t]*["']use server["']/m.test(code)) return "Server action";
  if (/\bexport\s+default\s*\{[\s\S]{0,400}?\b(?:async\s+)?fetch\s*\(/.test(code) || /addEventListener\s*\(\s*["']fetch["']/.test(code)) return "Cloudflare Worker";
  if (/\bexpress\s*\(\s*\)|\bexpress\.Router\s*\(|\bRouter\s*\(\s*\)/.test(code) && /\b(?:app|router|r)\.(?:post|get|put|patch|all|use)\s*\(/.test(code)) return "Express route";
  if (/\bnew\s+Hono\b|\bfastify\s*\(|\bDeno\.serve\s*\(|\bBun\.serve\s*\(|\bcreateServer\s*\(/i.test(code)) return "Server route";
  return null;
}
/** The kinds whose file path is the address: they are live wherever a word like "archive" sits below the app folder. */
export const FILE_ROUTED = /^(Supabase|Next\.js|Netlify|Vercel|Cloudflare Pages|Remix|SvelteKit|Nuxt|TanStack server route)/;
/** Files that can hold a page's browser code next to the route: only what a handler leads to counts. */
export const MIXED = new Set([TAN_FN, TAN_ROUTE, REMIX]);

const VERB = /^(?:get|post|put|patch|delete|all|options|head|route|use|on)$/;
const ROUTERISH = /^(?:app|router|r|server|api|fastify|hono|instance|[\w$]*(?:Router|Routes|App|Server|Api))$/;
const HTTP_METHODS = /^(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)$/;
const SERVE = /^(?:Deno\.serve|Bun\.serve|serve|(?:https?\.)?createServer|addEventListener|self\.addEventListener)$/;
const COMMON = /^(?:get|post|put|patch|create|run|send|use|set|call|delete|update|list|find|fetch|push|map|then|json|text|stream|start|init|execute|handle|add|remove|load|save|process|parse|open|close|query|invoke|next|request)$/;

/** Where the handler that holds this call starts, by position: used when no function leads to the call. */
const SEGMENT = /\bexport\s+(?:default\s+)?(?:async\s+)?function\b|\bexport\s+const\s+[\w$]+\s*=|\bexport\s+default\b|\b(?:app|router|r)\.(?:post|get|put|patch|delete|all)\s*\(|\bDeno\.serve\s*\(|\bserve\s*\(|\bBun\.serve\s*\(|\bhandler\s*=|\baddEventListener\s*\(/g;
export function segmentStart(bare, index) {
  let start = 0;
  for (const m of bare.matchAll(SEGMENT)) {
    if (m.index >= index) break;
    start = m.index;
  }
  return start;
}

export class Reach {
  constructor(project, { isClient }) {
    this.p = project;
    this.isClient = isClient;
  }

  kindOf(file) {
    const s = this.p.s(file);
    return (s._kind ??= { k: serverKind(file, s.code) ?? frameworkKind(file, s.code, () => (this._remix ??= usesRemix(this.p.files, this.p.names))) }).k;
  }

  /** Is the ( at open a route being set up, or a server being started? { recv, method, path } or null. */
  registration(file, open) {
    const s = this.p.s(file);
    const callee = s.callee(open);
    if (!callee) return null;
    const at = s.calleeAt;
    if (SERVE.test(callee)) {
      if (/addEventListener$/.test(callee) && !/^\s*["']fetch["']/.test(s.code.slice(open + 1, open + 20))) return null;
      return { recv: null, method: "serve", path: null, open, at };
    }
    const parts = callee.split(".");
    const method = parts.pop();
    if (!VERB.test(method) || !parts.length) return null;
    const first = s.args(open)[0];
    const path = first && /^["'`]([^"'`]*)["'`]\s*$/.exec(s.code.slice(first[0], first[1]))?.[1];
    // router.route("/x").post(handler)
    if (parts[parts.length - 1] === "()" || callee.startsWith("().")) {
      const p = s.prev(at - 1);
      const dot = s.bare[p] === "." ? s.prev(p - 1) : p;
      if (s.bare[dot] === ")" && s.match[dot] >= 0) {
        const inner = this.registration(file, s.match[dot]);
        if (inner) return { ...inner, method, open };
      }
      return null;
    }
    const recv = parts[parts.length - 1];
    if (!(ROUTERISH.test(recv) || (path !== undefined && /^[/*]/.test(path) && this.#isRouter(file, recv, open)))) return null;
    return { recv, method, path: path ?? null, open, at };
  }
  #isRouter(file, recv, at) {
    const s = this.p.s(file);
    const d = s.declOf(recv, at);
    return !!d?.init && /\bRouter\b|\bexpress\s*\(|\bfastify\s*\(|\bHono\b|\bElysia\b|\bKoa\b/i.test(s.bare.slice(...d.init).slice(0, 200));
  }

  /** Is this function what a request runs first? */
  entryOf(file, f) {
    const s = this.p.s(file);
    if (f._entry !== undefined) return f._entry;
    return (f._entry = this.#entryOf(file, s, f));
  }
  #entryOf(file, s, f) {
    if (this.isClient(file)) return null;
    const reg = this.#registeredAround(file, f.start);
    if (reg) return { file, fn: f, reg, wrappers: reg.wrappers, kind: this.#regKind(file, reg) };
    const kind = this.kindOf(file);
    const wrappers = f.wrapped ? this.#wrappersAround(s, f.start) : [];
    if (kind && this.isExportedHandler(file, s, f, kind)) return { file, fn: f, reg: null, wrappers, kind };
    if (f.how === "method") {
      const nest = this.#nest(s, f);
      if (nest) return { file, fn: f, reg: null, wrappers: [], kind: "Server route", nest };
    }
    return null;
  }
  #regKind(file, reg) {
    if (reg?.kind) return reg.kind;
    const k = this.kindOf(file);
    if (k) return k;
    return /\bfastify\b|\bhono\b/i.test(this.p.files.get(file)) ? "Server route" : "Express route";
  }

  // Up through asyncHandler( ... ) and { handler: ... } to app.post( ... ).
  #registeredAround(file, i) {
    const s = this.p.s(file);
    const wrappers = [], path = [];
    let at = i;
    for (const o of s.around(i)) {
      if (s.bare[o] === "{" && s.blockKind(o) !== "") return null;
      path.push(o);
      if (s.bare[o] !== "(") { at = o; continue; }
      const fw = frameworkCall(s, file, o, i, path);
      if (fw) return { recv: null, method: "serve", path: null, open: o, at: i, handlerAt: at, kind: fw.kind, gates: fw.gates, wrappers: wrappers.filter((w) => w !== "createHandlers") };
      const reg = this.registration(file, o);
      if (reg) return { ...reg, handlerAt: at, wrappers };
      const callee = s.callee(o);
      if (!callee) return null;
      wrappers.push(callee);
      at = s.calleeAt;
      if (wrappers.length > 4) return null;
    }
    return null;
  }
  #wrappersAround(s, i) {
    const out = [];
    for (const o of s.around(i)) {
      if (s.bare[o] !== "(") break;
      const c = s.callee(o);
      if (c) out.push(c);
    }
    return out;
  }

  // export default { fetch: withSupabase({ auth: "user" }, handler) }: the handler at i, inside one or more wrappers.
  #defaultFetch(file, s, i, kind) {
    if (!FETCH_KINDS.includes(kind)) return false;
    let at = i, wrapped = false;
    for (const o of s.around(i)) {
      if (s.bare[o] === "(") { if (!s.callee(o)) return false; at = s.calleeAt; wrapped = true; continue; }
      if (s.bare[o] !== "{" || !wrapped || !/(?<![\w$.])fetch\s*:\s*$/.test(s.bare.slice(Math.max(0, at - 60), at))) return false;
      return this.#defaultObject(file, s, o);
    }
    return false;
  }
  #defaultObject(file, s, o) {
    const head = s.bare.slice(Math.max(0, o - 200), o);
    if (/\b(?:export\s+default|module\.exports\s*=)\s*$/.test(head)) return true;
    const v = /\bconst\s+([\w$]+)\s*(?::[^=]{0,100})?=\s*$/.exec(head);
    return !!v && this.p.exportedAs(file, v[1]).includes("default");
  }

  isExportedHandler(file, s, f, kind) {
    if (kind === SVELTE && (f.how === "method" || f.how === "prop")) return /\+page\.server\./.test(file) && svelteAction(s, f);
    if (f.parent && f.how !== "method" && f.how !== "prop") return kind === "Server action" && /^\{\s*["']use server["']/.test(s.code.slice(f.bodyStart, f.bodyStart + 60));
    const inDefaultObject = () => {
      for (const o of s.around(f.start)) {
        if (s.bare[o] !== "{") return false;
        return this.#defaultObject(file, s, o);
      }
      return false;
    };
    if (f.how === "method" || f.how === "prop") return FETCH_KINDS.includes(kind) && f.name === "fetch" && inDefaultObject();
    if (f.how === "arg" && this.#defaultFetch(file, s, f.start, kind)) return true;
    const names = f.isDefault ? ["default"] : f.exportedAs ? [f.exportedAs] : f.name ? this.p.exportedAs(file, f.name) : [];
    if (kind === "Next.js route handler") return names.some((n) => HTTP_METHODS.test(n));
    if (kind === "Next.js API route") return names.includes("default");
    if (kind === "Vercel function" || kind === "Netlify function") return names.some((n) => n === "default" || n === "handler" || HTTP_METHODS.test(n));
    if (kind === "Cloudflare Pages function") return names.some((n) => /^onRequest/.test(n));
    if (kind === "Server action") return names.length > 0;
    if (frameworkExport(kind, file, names)) return true;
    return false;
  }

  // NestJS: @Post() chat(...) in a class marked @Controller.
  #nest(s, f) {
    const head = this.#decorators(s, f.start);
    if (!/@(?:Get|Post|Put|Patch|Delete|All|Sse|Query|Mutation)\s*\(/.test(head)) return null;
    for (const o of s.around(f.start)) {
      if (s.bare[o] !== "{") return null;
      const cls = s.bare.slice(0, o).lastIndexOf("class ");
      if (cls < 0) return null;
      let c = cls;
      const before = /\b(?:export\s+)?(?:default\s+)?(?:abstract\s+)?$/.exec(s.bare.slice(Math.max(0, cls - 40), cls));
      if (before) c -= before[0].length;
      const classHead = this.#decorators(s, c);
      return /@(?:Controller|Resolver)\s*\(/.test(classHead) ? { text: `${classHead}\n${head}` } : null;
    }
    return null;
  }
  #decorators(s, at) {
    let i = s.prev(at - 1), from = at;
    for (let k = 0; k < 12; k++) {
      let e = i;
      if (s.bare[e] === ")" && s.match[e] >= 0) e = s.prev(s.match[e] - 1);
      const w = s.wordEndingAt(e);
      if (!w || s.bare[e - w.length] !== "@") break;
      from = e - w.length;
      i = s.prev(from - 1);
    }
    return s.code.slice(from, at);
  }

  /**
   * Every way in to the position `index` of `file`. Returns { ways: [{ entry, hops }], complete }, where complete is
   * false when the trail was cut short. hops: [{ file, fn, from, to, callOpen }], outermost first; callOpen is the (
   * of the call that leads to the next hop, when there is one.
   */
  ways(file, index) {
    this.count = 0;
    this.steps = 0;
    this.complete = true;
    this.cut = false;
    const ways = this.#ways(file, index, 0, new Set());
    return { ways, complete: this.complete, cut: this.cut };
  }
  #ways(file, index, depth, seen, within = undefined) {
    if (depth > MAX_HOPS || this.count >= MAX_WAYS || ++this.steps > MAX_STEPS) { this.complete = false; this.cut = true; return []; }
    const s = this.p.s(file);
    let f = within ?? s.fnAt(index);
    while (f) {
      const entry = this.entryOf(file, f);
      if (entry) { this.count++; return [{ entry, hops: [{ file, fn: f, from: f.start, to: index }] }]; }
      if (f.name && !(f.how === "arg" && !f.wrapped)) break;
      if (!f.parent) break;
      f = f.parent;
    }
    if (!f) { this.complete = false; return []; }
    const key = `${file}:${f.start}`;
    if (seen.has(key)) return [];
    const next = new Set(seen).add(key);
    const { sites, known, more } = this.sites(file, f);
    if (!sites.length && !known) this.complete = false;
    if (more) this.cut = true;
    const out = [];
    for (const site of sites) {
      const hop = { file, fn: f, from: f.start, to: index };
      const t = this.p.s(site.file);
      if (site.open < 0) {
        // Handed over by name: router.post("/x", chat), or export default withAuth(handler).
        const reg = !this.isClient(site.file) && this.#registeredAround(site.file, site.index);
        if (reg) { this.count++; out.push({ entry: { file: site.file, fn: f, fnFile: file, reg, wrappers: reg.wrappers, kind: this.#regKind(site.file, reg), at: site.index }, hops: [hop] }); continue; }
        if (!t.fnAt(site.index)) {
          const kind = !this.isClient(site.file) && this.kindOf(site.file);
          const stmt = t.bare.slice(Math.max(0, t.bare.lastIndexOf("\n", site.index), t.bare.lastIndexOf(";", site.index)), site.index);
          const m = /\bexport\s+(?:default|const\s+([\w$]+)\s*(?::[^=]{0,80})?=)|\bmodule\.exports\s*=|\bexports\.([\w$]+)\s*=/.exec(stmt);
          if (kind && ((m && FILE_ROUTED.test(kind) && this.#routedName(kind, m[1] ?? m[2] ?? "default")) || this.#defaultFetch(site.file, t, site.index, kind))) { this.count++; out.push({ entry: { file: site.file, fn: f, fnFile: file, reg: null, wrappers: this.#wrappersAround(t, site.index), kind, at: site.index }, hops: [hop] }); }
          else if (kind) this.complete = false;
          continue;
        }
      }
      for (const w of this.#ways(site.file, site.index, depth + 1, next)) {
        const last = w.hops[w.hops.length - 1];
        out.push({ entry: w.entry, hops: [...w.hops.slice(0, -1), { ...last, callOpen: site.open }, hop] });
      }
    }
    // new ReadableStream({ async start(controller) { ... } }): whoever takes the object calls it, so it runs as part of
    // the function it is written in.
    if (!out.length && f.parent && (f.how === "method" || f.how === "prop")) {
      for (const w of this.#ways(file, f.start, depth + 1, next, f.parent)) out.push({ entry: w.entry, hops: [...w.hops, { file, fn: f, from: f.start, to: index }] });
    }
    return out;
  }
  #routedName(kind, n) {
    if (kind === "Next.js route handler") return HTTP_METHODS.test(n);
    if (kind === "Cloudflare Pages function") return /^onRequest/.test(n);
    if (kind === REMIX || kind === SVELTE) return n === "action" || n === "loader" || n === "load" || HTTP_METHODS.test(n);
    return n === "default" || n === "handler" || HTTP_METHODS.test(n);
  }

  /** Where a function is called or handed over by name. known: false when its callers can't be told from its name. */
  sites(file, f) {
    if (f._sites) return f._sites;
    const s = this.p.s(file);
    const out = [];
    let known = true;
    const member = f.how === "method" || f.how === "prop";
    const add = (g, t, i, len) => {
      if (g === file && f.start <= i && i < f.end) return; // calls itself
      const a = t.next(i + len);
      let open = t.bare[a] === "(" ? a : -1;
      if (open < 0 && t.bare[a] === "?" && t.bare[a + 1] === "." && t.bare[a + 2] === "(") open = a + 2;
      if (open < 0 && /^\.(?:call|apply)\s*\(/.test(t.bare.slice(a, a + 12))) open = t.bare.indexOf("(", a);
      if (open < 0 && t.bare[a] === ":" ) return; // a key, or a type
      if (open < 0 && t.bare[a] === "=" && t.bare[a + 1] !== "=" ) return;
      out.push({ file: g, index: i, open });
    };
    const plain = (g, t, name) => {
      for (const m of t.bare.matchAll(new RegExp(String.raw`(?<![\w$.])${esc(name)}(?![\w$])`, "g"))) {
        const before = t.bare.slice(Math.max(0, m.index - 40), m.index);
        if (/(?:\bfunction\s*\*?|\b(?:const|let|var|class|typeof|interface|type))\s*$/.test(before)) continue;
        if (this.#inImportOrExport(t, m.index)) continue;
        if (g === file && t.declOf(name, m.index)?.init && f.how === "decl") continue; // another variable of that name
        add(g, t, m.index, name.length);
      }
    };
    const onReceiver = (g, t, locals, name) => {
      for (const m of t.bare.matchAll(new RegExp(String.raw`(?<=\.\s{0,20})${esc(name)}(?![\w$])`, "g"))) {
        const dot = t.prev(m.index - 1);
        const r = t.prev(dot - 1);
        const fromQ = t.bare[r] === "?" || t.bare[r] === "!" ? t.prev(r - 1) : r;
        const recv = t.bare[fromQ] === ")" && t.match[fromQ] >= 0 ? (t.callee(t.match[fromQ]).split(".").pop() || null) : t.wordEndingAt(fromQ);
        if (!recv) continue;
        if (this.#standsFor(t, recv, locals) || (!COMMON.test(name) && g !== file && !this.#isLibrary(g, recv))) add(g, t, m.index, name.length);
      }
    };
    if (!member) {
      const names = f.isDefault ? ["default"] : f.exportedAs ? [f.exportedAs] : f.name ? this.p.exportedAs(file, f.name) : [];
      if (f.name && f.name !== "default" && !f.exportedAs) plain(file, s, f.name);
      if (names.length) for (const g of this.p.importers(file)) {
        const t = this.p.s(g);
        for (const [local, imported] of this.p.namesFrom(g, file)) {
          if (names.includes(imported) || (imported === "*" && names.includes("default"))) plain(g, t, local);
          if (imported === "*" || imported === "default") for (const n of names) if (n !== "default") onReceiver(g, t, new Set([local]), n);
        }
      }
      known = !!f.name;
    } else {
      const holder = this.#holder(s, f);
      const inside = new Set(["this", holder].filter(Boolean));
      onReceiver(file, s, inside, f.name);
      for (const g of this.p.importers(file)) {
        const locals = new Set(this.p.namesFrom(g, file).keys());
        if (locals.size) onReceiver(g, this.p.s(g), locals, f.name);
      }
      known = out.length > 0;
    }
    return (f._sites = { sites: out.slice(0, MAX_SITES), known, more: out.length > MAX_SITES });
  }
  // const x = await import("lodash"): x.y() isn't ours.
  #isLibrary(g, recv) {
    const v = this.p.imports(g).get(recv);
    return !!v && !v.target;
  }
  #standsFor(t, recv, locals) {
    if (locals.has(recv)) return true;
    const L = [...locals].filter((x) => x !== "this").map(esc).join("|");
    if (!L) return false;
    return new RegExp(String.raw`(?<![\w$])${esc(recv)}\s{0,10}[?!]?\s{0,10}(?::\s{0,10}(?:${L})(?![\w$])|=\s{0,10}(?:await\s{1,10})?(?:new\s{1,10})?(?:${L})(?![\w$]))`).test(t.bare);
  }
  // The class or the object a method belongs to.
  #holder(s, f) {
    for (const o of s.around(f.start)) {
      if (s.bare[o] !== "{") return null;
      const head = s.bare.slice(Math.max(0, o - 300), o);
      return /\bclass\s+([\w$]+)[^{}]*$/.exec(head)?.[1] ?? /\b(?:const|let|var)\s+([\w$]+)\s*(?::[^=]{0,100})?=\s*$/.exec(head)?.[1] ?? null;
    }
    return null;
  }
  #inImportOrExport(t, i) {
    for (const o of t.around(i)) {
      if (t.bare[o] !== "{") return false;
      const head = t.bare.slice(Math.max(0, o - 40), o);
      return /\b(?:import|export)\s*(?:type\s*)?(?:[\w$]+\s*,\s*)?$|\bmodule\.exports\s*=\s*$|\bexport\s+default\s*$/.test(head) || (/\b(?:const|let|var)\s*$/.test(head) && /^\s*=\s*(?:await\s+import|require)\b/.test(t.bare.slice(t.match[o] + 1, t.match[o] + 40)));
    }
    const line = t.bare.slice(t.bare.lastIndexOf("\n", i - 1) + 1, i);
    return /^\s*import\b/.test(line) || /^\s*export\s+default\s*$/.test(line) || /^\s*(?:module\.exports|(?:module\.)?exports\.[\w$]+)\s*=\s*$/.test(line);
  }

  // ---------- What runs before the handler: middleware on the route, app.use() above it, and the files that mount it

  /**
   * Chains of middleware for a registered route: one list per place the router is mounted. Each item is
   * { file, range: [a, b], sure } (sure: false when its path can't be compared). mounted: false when the router leaves
   * this file and no place that mounts it was found.
   */
  chains(entry) {
    const { reg, file } = entry;
    if (!reg || reg.method === "serve") return { chains: [(reg?.gates ?? []).map((range) => ({ file, range, sure: true }))], mounted: true };
    const s = this.p.s(file);
    const own = this.#argItems(file, reg.open, reg.handlerAt ?? s.match[reg.open]);
    const { chains, mounted } = this.#above(file, reg.recv, reg.at, reg.path, 0, new Set());
    return { chains: chains.map((c) => [...c, ...own]), mounted };
  }
  #argItems(file, open, until, sure = true) {
    const s = this.p.s(file);
    return s.args(open).filter(([a, b]) => b <= until && !/^["'`]/.test(s.code[a])).map((range) => ({ file, range, call: [open, s.match[open]], sure }));
  }

  #above(file, recv, at, path, depth, seen) {
    const s = this.p.s(file);
    const items = [];
    const key = `${file}:${recv}:${at}`;
    if (!recv || depth > 4 || seen.has(key)) return { chains: [items], mounted: depth <= 4 };
    seen.add(key);
    // app.use(x), fastify.register(x), fastify.addHook("onRequest", x) above this line on the same router.
    for (const m of s.bare.matchAll(new RegExp(String.raw`(?<![\w$.])${esc(recv)}\s*\.\s*(use|register|addHook)\s*\(`, "g"))) {
      if (m.index >= at) break;
      const open = m.index + m[0].length - 1;
      if (s.match[open] < 0 || s.match[open] > at || s.runsBefore(m.index, at) === "no") continue;
      const args = s.args(open);
      const first = args[0] && /^["'`]([^"'`]*)["'`]\s*$/.exec(s.code.slice(args[0][0], args[0][1]))?.[1];
      let sure = s.runsBefore(m.index, at) === "yes";
      if (m[1] === "use" && first !== undefined) {
        const c = covers(first, path);
        if (c === "no") continue;
        if (c === "maybe") sure = false;
      } else if (m[1] === "use" && args[0] && /^\[|^[A-Z_]+\b(?!\s*\()/.test(s.code.slice(args[0][0], args[0][1]))) sure = false;
      items.push(...this.#argItems(file, open, s.match[open], sure));
    }
    // Where this router goes: app.use("/api", router), fastify.register(routes), routes(app).
    const mounts = [];
    const f = s.fnAt(at);
    let owner = null;
    for (let x = f; x; x = x.parent) if (this.p.s(file).params(x).some((t) => new RegExp(String.raw`^${esc(recv)}(?![\w$])`).test(t))) { owner = x; break; }
    const isRoot = !owner && (() => { const d = s.declOf(recv, at); return !!d?.init && /^(?:await\s+)?(?:express|fastify|Fastify|new\s+Koa)\s*\(/.test(s.bare.slice(...d.init)); })();
    const addMount = (g, i, whole) => {
      const t = this.p.s(g);
      for (const o of t.around(i)) {
        if (t.bare[o] !== "(") continue;
        const callee = t.callee(o);
        const cAt = t.calleeAt;
        const m = /(?:^|\.)([\w$]+)\.(use|register|route)$/.exec(callee);
        if (m) {
          const a0 = t.args(o)[0];
          const prefix = a0 && /^["'`]([^"'`]*)["'`]\s*$/.exec(t.code.slice(a0[0], a0[1]))?.[1];
          const opt = /\bprefix\s*:\s*["'`]([^"'`]*)/.exec(t.code.slice(o, t.match[o]))?.[1];
          // app.use(PREFIX, router): the address isn't written here, so nothing can be compared with it.
          const unknown = prefix === undefined && a0 && a0[1] <= i && m[2] !== "register" && !/[(]|=>/.test(t.bare.slice(a0[0], a0[1])) && t.args(o).length > 1 && /^(?:[A-Z][A-Z_0-9]*|`|[\w$]*(?:path|prefix|base)\w*|[\w$]+\.[\w$.]+)/i.test(t.code.slice(a0[0], a0[1]));
          mounts.push({ file: g, recv: m[1], at: cAt, path: unknown ? null : join(prefix ?? opt ?? "", path), items: this.#argItems(g, o, i) });
          return;
        }
        if (!whole) return;
        // routes(app): the router is what it is called with.
        const arg = t.args(o).map(([a, b]) => t.bare.slice(a, b).trim()).find((x) => ROUTERISH.test(x));
        if (arg) mounts.push({ file: g, recv: arg, at: cAt, path, items: [] });
        return;
      }
    };
    let leaves = false;
    if (owner) {
      const o = owner.name || owner.isDefault ? this.sites(file, owner.name ? owner : { ...owner, name: "default" }) : { sites: [] };
      leaves = o.sites.length > 0 || !!owner.isDefault || !!(owner.name && this.p.exportedAs(file, owner.name).length);
      for (const site of o.sites) if (site.open >= 0) { const t = this.p.s(site.file); const arg = t.args(site.open).map(([a, b]) => t.bare.slice(a, b).trim()).find((x) => ROUTERISH.test(x)); if (arg) mounts.push({ file: site.file, recv: arg, at: site.index, path, items: [] }); } else addMount(site.file, site.index, false);
      // app.register(async (api) => { api.post(...) })
      if (owner.how === "arg" && !owner.wrapped) { leaves = true; addMount(file, owner.start, false); }
    } else if (!isRoot) {
      for (const m of s.bare.matchAll(new RegExp(String.raw`(?<![\w$.])${esc(recv)}(?![\w$])(?!\s*[.=:])`, "g"))) if (m.index !== s.declOf(recv, at)?.start) addMount(file, m.index, false);
      // A function that builds the router and returns it: app.use("/api", createRoutes()).
      const maker = f && s.declOf(recv, at) ? s.fnAt(s.declOf(recv, at).start) : null;
      const names = maker ? [] : this.p.exportedAs(file, recv);
      if (maker) for (const site of this.sites(file, maker).sites) addMount(site.file, site.index, false);
      leaves = names.length > 0 || !!maker || mounts.length > 0;
      if (names.length) for (const g of this.p.importers(file)) for (const [local, imported] of this.p.namesFrom(g, file)) {
        if (!names.includes(imported) && !(imported === "*" && names.includes("default"))) continue;
        for (const m of this.p.s(g).bare.matchAll(new RegExp(String.raw`(?<![\w$.])${esc(local)}(?![\w$])`, "g"))) if (!this.#inImportOrExport(this.p.s(g), m.index)) addMount(g, m.index, false);
      }
      // require("./routes/ai") written straight into app.use().
      if (names.length && !mounts.length) for (const g of this.p.importers(file)) for (const m of this.p.s(g).code.matchAll(/\brequire\s*\(\s*["'][^"']+["']\s*\)/g)) if (this.p.leadsTo(this.#requireTarget(g, m[0]), file)) addMount(g, m.index, false);
    }
    if (!mounts.length) return { chains: [items], mounted: isRoot || !leaves || (!owner && this.#isEntry(file, recv)) };
    const chains = [];
    let mounted = true;
    if (mounts.length > MAX_MOUNTS) chains.push([...items]); // the ones not read may have nothing in front
    for (const m of mounts.slice(0, MAX_MOUNTS)) {
      const up = this.#above(m.file, m.recv, m.at, m.path, depth + 1, seen);
      if (!up.mounted) mounted = false;
      for (const c of up.chains) chains.push([...c, ...m.items, ...items]);
    }
    return { chains, mounted };
  }
  /**
   * new Hono() sent out of the file that starts the app (src/index.ts, or a platform's own route file), or handed to
   * the server there, with no other file taking it in: nothing sits above it. A routes/ai/index.ts nobody is seen
   * mounting stays unknown.
   */
  #isEntry(file, recv) {
    const s = this.p.s(file);
    if (new RegExp(String.raw`(?<![\w$.])${esc(recv)}\s*\.\s*(?:listen\s*\(|fetch\b)|\b(?:serve|handle)\s*\(\s*${esc(recv)}\s*[,)]`).test(s.bare)) return true;
    if (this.p.importers(file).some((g) => !/(?:^|\/)(?:tests?|__tests__)\/|\.(?:test|spec)\./.test(g))) return false;
    return /^(?:(?:apps|packages|services)\/[^/]+\/)?(?:(?:src|server|worker|backend|api)\/)*(?:index|main|server|worker|app)\.[mc]?[jt]sx?$/.test(file) || FILE_ROUTED.test(this.kindOf(file) ?? "");
  }
  #requireTarget(g, text) {
    const spec = /["']([^"']+)["']/.exec(text)[1];
    return this.p.resolve(g, spec) ?? "";
  }
}

const join = (a, b) => (b === null || b === undefined ? null : `${a.replace(/\/+$/, "")}/${b.replace(/^\/+/, "")}`);

/** Does app.use(U) run for a route at path P? "yes", "no" or "maybe". */
export function covers(use, path) {
  const u = use.replace(/\/?\*+$/, "").replace(/\/+$/, "");
  if (u === "") return "yes";
  if (path === null) return "maybe";
  if (/[:*(+?]/.test(u)) return "maybe";
  const p = path.replace(/\/+$/, "");
  return p === u || p.startsWith(`${u}/`) ? "yes" : /[:*(+?]/.test(p.slice(0, u.length)) ? "maybe" : "no";
}
