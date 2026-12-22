// Frameworks whose routes are found by file name or by a function wrapped around the handler: TanStack Start, Remix and
// React Router, SvelteKit, and Nuxt.
export const TAN_FN = "TanStack server function", TAN_ROUTE = "TanStack server route", REMIX = "Remix or React Router route", SVELTE = "SvelteKit route", NUXT = "Nuxt server route";
export const HTTP = /^(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)$/;

const REMIX_SERVER = /["']@remix-run\/(?:node|cloudflare|cloudflare-pages|cloudflare-workers|deno|serve|dev|server-runtime|express|vercel|netlify)\b|["']@react-router\/(?:dev|node|cloudflare|serve|express|architect|fs-routes)\b/;
const NUXT_HANDLER = /^(?:define(?:Cached|Lazy|Websocket)?EventHandler|(?:cached|lazy)?[eE]ventHandler)$/;
const NUXT_FILE = /(?:^|\/)server\/(?:api|routes)\/.+\.[mc]?[jt]s$/;
const TAN_FILE_ROUTE = /^(?:createFileRoute|createRootRoute|createRootRouteWithContext|createServerFileRoute|createServerRootRoute|createAPIFileRoute)$/;

/** Does the project run Remix or React Router on a server? A browser-only app has loaders too, but nobody can call them. */
export const usesRemix = (files, names) => names.some((n) => REMIX_SERVER.test(files.get(n)));

export function frameworkKind(name, code, isRemix) {
  if (/\bcreateServerFn\s*[(<]/.test(code)) return TAN_FN;
  if (/\bcreate(?:Server(?:File|Root)|APIFile)Route\s*\(/.test(code) || (/\bcreate(?:File|Root)Route(?:WithContext)?\b/.test(code) && /\bserver\s*:\s*\{/.test(code) && /\bhandlers\s*:/.test(code))) return TAN_ROUTE;
  if (/(?:^|\/)src\/routes\/(?:.*\/)?\+(?:server|(?:page|layout)\.server)\.[jt]s$/.test(name)) return SVELTE;
  if (NUXT_FILE.test(name) && /\b(?:define\w*EventHandler|\w*[eE]ventHandler)\s*\(/.test(code)) return NUXT;
  if (/(?:^|\/)app\/(?:.*\/)?[^/]+\.[jt]sx?$/.test(name) && /\bexport\s+(?:async\s+)?(?:function\s*\*?|const|let)\s+(?:action|loader)\b|\bexport\s*\{[^}]{0,2000}\b(?:action|loader)\b/.test(code) && isRemix()) return REMIX;
  return null;
}

/** Is a function exported under one of these names what the framework runs for a request? */
export function frameworkExport(kind, file, names) {
  if (kind === REMIX) return names.some((n) => n === "action" || n === "loader");
  if (kind === SVELTE) return names.some((n) => (/\+server\./.test(file) ? HTTP.test(n) || n === "fallback" : n === "load"));
  return false;
}
/** export const actions = { default: async ({ request }) => ... } in SvelteKit. */
export function svelteAction(s, f) {
  for (const o of s.around(f.start)) return s.bare[o] === "{" && /\bexport\s+const\s+actions\s*(?::[^=]{0,100})?=\s*$/.test(s.bare.slice(Math.max(0, o - 200), o));
  return false;
}

// a().b().c( -> [{ name: "c", open }, { name: "b", open }, { name: "a", open }]
function chain(s, open) {
  const out = [];
  for (let o = open, k = 0; k < 12; k++) {
    const callee = s.callee(o);
    if (!callee) return out;
    if (!callee.startsWith("().")) { out.push({ name: callee, open: o }); return out; }
    out.push({ name: callee.slice(3), open: o });
    const close = s.prev(s.prev(s.calleeAt - 1) - 1);
    if (s.bare[close] !== ")" || s.match[close] < 0) return out;
    o = s.match[close];
  }
  return out;
}

const keyBefore = (s, i) => /([\w$]+)["']?\s*:\s*(?:async\s+)?$/.exec(s.code.slice(Math.max(0, i - 100), i))?.[1] ?? null;
// The value of `key` written straight inside the object at o.
function valueOf(s, o, key) {
  const out = [];
  for (const m of s.bare.slice(o, s.match[o]).matchAll(new RegExp(String.raw`(?<![\w$.])(?:${key})\s*:\s*`, "g"))) {
    const at = o + m.index;
    let inner = -1;
    for (const x of s.around(at)) { inner = x; break; }
    if (inner === o) { const a = at + m[0].length; out.push([a, s.exprEnd(a)]); }
    if (out.length > 5) break;
  }
  return out;
}

/**
 * The handler at `i` is inside the ( at `open`. When that call is one of these frameworks setting up a route:
 * { kind, gates }, where gates are the ranges naming what runs before the handler. `path` is the brackets passed on the
 * way out from the handler.
 */
export function frameworkCall(s, file, open, i, path) {
  const links = chain(s, open);
  const root = links.at(-1)?.name;
  if (root === "createServerFn" && links[0].name === "handler") {
    if (!s.args(open)[0] || s.args(open)[0][0] > i || s.args(open)[0][1] < i) return null;
    return { kind: TAN_FN, gates: links.filter((l) => l.name === "middleware").flatMap((l) => s.args(l.open)) };
  }
  if (links.length === 1 && NUXT_HANDLER.test(root) && NUXT_FILE.test(file)) {
    const gates = path.filter((o) => s.bare[o] === "{").flatMap((o) => valueOf(s, o, "onRequest|onBeforeResponse|middleware"));
    return { kind: NUXT, gates };
  }
  // createFileRoute("/x")({ server: { handlers: { POST } } }), createServerFileRoute("/x").methods({ POST })
  let maker = root;
  if (!links.length) {
    const close = s.prev(open - 1);
    if (s.bare[close] !== ")" || s.match[close] < 0) return null;
    maker = chain(s, s.match[close]).at(-1)?.name;
  }
  if (!maker || !TAN_FILE_ROUTE.test(maker)) return null;
  const word = /^(?:async\s+)?([\w$]+)\s*(?=[(,}])/.exec(s.bare.slice(i, i + 120))?.[1] ?? null; // POST(...) {, or { POST }
  const objects = path.filter((o) => s.bare[o] === "{");
  const keys = [keyBefore(s, i), word, ...objects.map((o) => keyBefore(s, o))].filter(Boolean);
  if (!keys.some((k) => HTTP.test(k) || k === "ANY")) return null;
  if (/^create(?:File|Root)Route/.test(maker) && !keys.includes("server")) return null;
  return { kind: TAN_ROUTE, gates: [...objects.flatMap((o) => valueOf(s, o, "middleware")), ...links.filter((l) => l.name === "middleware").flatMap((l) => s.args(l.open))] };
}

/** Code the framework runs before every route, that could turn a request away: [{ name, code }]. */
export function frameworkGates(kind, files, names) {
  const pick = (re, has) => names.filter((n) => re.test(n) && has.test(files.get(n))).map((n) => ({ name: n, code: files.get(n) }));
  if (kind === SVELTE) return pick(/(?:^|\/)hooks\.server\.[jt]s$/, /\bhandle\b/);
  if (kind === NUXT) return pick(/(?:^|\/)server\/middleware\//, /./);
  if (kind === TAN_FN || kind === TAN_ROUTE) return pick(/(?:^|\/)(?:start|global-middleware)\.[jt]sx?$/, kind === TAN_FN ? /\bfunctionMiddleware\b|\brequestMiddleware\b|\bregisterGlobalMiddleware\b/ : /\brequestMiddleware\b/);
  if (kind === REMIX) return pick(/(?:^|\/)app\//, /\bexport\s+const\s+(?:unstable_)?middleware\b/);
  return [];
}

/** Does this gate run before the route in `file`? In Remix and React Router only the root and the routes above it do. */
export function gateCovers(kind, gate, file, files) {
  if (kind !== REMIX || gate === file || /(?:^|\/)app\/root\.[jt]sx?$/.test(gate)) return true;
  const app = /^(.*?(?:^|\/)app\/)/.exec(file)?.[1] ?? "";
  // Routes nested by a config file: which one is above which isn't followed.
  const config = files.get(`${app}routes.ts`) ?? files.get(`${app}routes.js`) ?? "";
  if (/\b(?:layout|route|prefix)\s*\(/.test(config)) return gate.startsWith(app);
  const id = (n) => n.replace(/\.[jt]sx?$/, "").replace(/\/(?:route|index)$/, "");
  return file.startsWith(`${id(gate)}.`) || file.startsWith(`${id(gate)}/`);
}

/** Names Nuxt makes available everywhere under server/ without an import: name -> file in server/utils. */
export function nuxtUtils(files, names) {
  const out = new Map(); // "app folder" -> Map(name -> { target, imported })
  if (!names.some((n) => /(?:^|\/)(?:nuxt|nitro)\.config\.[mc]?[jt]s$/.test(n))) return out;
  for (const n of names) {
    const m = /^(.*?)server\/utils\/(?:.*\/)?([\w.-]+?)\.[mc]?[jt]s$/.exec(n);
    if (!m || (m[1] && !m[1].endsWith("/"))) continue;
    if (!out.has(m[1])) out.set(m[1], new Map());
    const map = out.get(m[1]);
    for (const x of files.get(n).matchAll(/\bexport\s+(?:async\s+)?(?:function\s*\*?|const|let|class)\s+([\w$]+)/g)) if (!map.has(x[1])) map.set(x[1], { target: n, imported: x[1] });
    if (/\bexport\s+default\b/.test(files.get(n))) { const name = m[2].replace(/[-_.](\w)/g, (_, c) => c.toUpperCase()); if (!map.has(name)) map.set(name, { target: n, imported: "default" }); }
  }
  return out;
}
