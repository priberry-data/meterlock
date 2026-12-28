// Paid keys in code the browser downloads, or written into any code.
import { KEY_SHAPES, PAID_KEY_NAME, PLACEHOLDER, inComment, aiSdkInBrowser } from "./key-patterns.mjs";
import { resolveLocal } from "./project.mjs";

const CODE_FILE = /\.([mc]?[jt]sx?|vue|svelte|astro)$/;
const GEMINI = /generativelanguage\.googleapis\.com|\bGoogleGenerativeAI\b|["'](?:npm:)?@google\/(?:genai|generative-ai)\b|["'](?:npm:)?@ai-sdk\/google["']/;
const FIREBASE_AI = /["'](?:@firebase\/(?:ai|vertexai)|firebase\/(?:ai|vertexai(?:-preview)?))["']/;
const FIREBASE_FIELD = /\b(?:authDomain|messagingSenderId|storageBucket|measurementId|databaseURL)\b/;
const MAPS = /maps\.google(?:apis)?\.com|google_?maps?|maps?_?(?:api_?)?key|\bgmaps?\b/i;

// A Google key that is public by design: a Firebase web config, or a Maps key. "firebase", "maps" or null.
function publicGoogleKey(s, i) {
  for (const o of s.around(i)) {
    if (s.bare[o] !== "{") continue;
    if (s.blockKind(o) !== "") break;
    if (FIREBASE_FIELD.test(s.code.slice(o, s.match[o]))) return "firebase";
    break;
  }
  const line = s.code.slice(Math.max(s.code.lastIndexOf("\n", i) + 1, i - 300), i);
  // The name it is given, or the address it is part of.
  const near = line.slice(Math.max(line.lastIndexOf(";"), line.lastIndexOf(",")) + 1);
  if (/firebase/i.test(near)) return "firebase";
  return MAPS.test(near) ? "maps" : null;
}

// Real reads of a build variable: import.meta.env.X, process.env.X, env["X"], const { X } = import.meta.env, or
// SvelteKit's $env/static/public. The same name inside a message or a help text ships no key.
function reads(s, re) {
  const out = [];
  for (const m of s.code.matchAll(new RegExp(re.source, "g"))) {
    const i = m.index;
    const before = s.code.slice(Math.max(0, i - 80), i);
    const inString = s.bare[i] === " ";
    const how = /\bimport\.meta\.env\b/.test(before.slice(-40)) ? "vite" : /\bprocess\.env\b/.test(before.slice(-30)) ? "process" : "env";
    if (inString) {
      if (/(?:\benv|\w*env\w*)\s*\??\.?\s*\[\s*["'`]$/i.test(before) || /\b\w*env\w*\s*\(\s*["'`]$/i.test(before)) out.push({ index: i, name: m[1], how });
      continue;
    }
    if (/\w*env\w*\s*[!?]?\s*\)?\s*\??\.\s*$/i.test(before) || /\bas\s+any\s*\)\s*\??\.(?:env\??\.)?\s*$/.test(before)) { out.push({ index: i, name: m[1], how }); continue; }
    for (const o of s.around(i)) {
      if (s.bare[o] !== "{") break;
      const after = s.code.slice(s.match[o] + 1, s.match[o] + 80);
      const from = /^\s*(?::[^=]{0,60})?=\s*[\w$.()\s]*env\b/i.exec(after);
      if (from) out.push({ index: i, name: m[1], how: /process\.env/.test(after) ? "process" : "vite" });
      else if (/^\s*from\s*["']\$env\/static\/public["']/.test(after)) out.push({ index: i, name: m[1], how: "env" });
      break;
    }
  }
  return out;
}

// The folder's own Vite setup, looking upwards: null when there is none (or another build tool sits beside it).
function viteConfig(files, name) {
  const dir = name.split("/").slice(0, -1);
  for (let k = dir.length; k >= 0; k--) {
    const d = k ? `${dir.slice(0, k).join("/")}/` : "";
    for (const ext of ["ts", "js", "mjs", "mts", "cjs"]) if (files.has(`${d}vite.config.${ext}`)) return { dir: d, text: files.get(`${d}vite.config.${ext}`) };
    if (["next.config.js", "next.config.mjs", "next.config.ts", "webpack.config.js", "craco.config.js", "nuxt.config.ts"].some((f) => files.has(d + f))) return null;
  }
  return null;
}
// Vite puts import.meta.env.VITE_X into the page, but not process.env.VITE_X, unless its config is told to.
const definesProcessEnv = (text) => /process\.env|["']process["']|envCompatible|env-compatible|EnvironmentPlugin|vite-plugin-environment|nodePolyfills|envPrefix/i.test(text.replace(/\bprocess\.env\.(?:NODE_ENV|PORT|HOST|CI|TAURI_\w+|REPL_ID)\b/g, ""));

/**
 * Files the browser app never loads: only for a plain Vite app whose page and every import can be followed. Returns a
 * Set of the files that are loaded, or null when that can't be told.
 */
function loadedFiles(files, project, dir) {
  const page = files.get(`${dir}index.html`);
  const config = viteConfig(files, `${dir}index.html`);
  if (!page || !config || /\brollupOptions\b|\blib\s*:|\binput\s*:|\balias\b(?![^}\]]{0,300}["'@./\w\s:,(){}[\]]*src)/.test(config.text)) return null;
  const scripts = [...page.matchAll(/<script\b[^>]*\bsrc\s*=\s*["']([^"']+)["']/gi)].map((m) => m[1]).filter((x) => !/^(?:https?:)?\/\//.test(x));
  if (!scripts.length || /<script\b(?![^>]*\bsrc\s*=)[^>]*type\s*=\s*["']module["']/i.test(page)) return null;
  const seen = new Set(), queue = [];
  for (const x of scripts) { const p = resolveLocal(`${dir}index.html`, `./${x.replace(/^\/+/, "").replace(/\?.*$/, "")}`, files); if (!p) return null; queue.push(p); }
  while (queue.length) {
    const n = queue.pop();
    if (seen.has(n)) continue;
    seen.add(n);
    if (!CODE_FILE.test(n)) continue;
    const text = project.s(n).code;
    if (/import\.meta\.glob|\bimport\s*\(\s*(?!\s*["'])|\bnew\s+(?:Shared)?Worker\b|\brequire\s*\(/.test(text)) return null;
    for (const m of text.matchAll(/\b(?:from|import)\s*\(?\s*["']([^"'\n]+)["']/g)) {
      if (!/^(?:[.#~]|@\/|\/)/.test(m[1])) continue;
      const spec = m[1].replace(/\?.*$/, "");
      if (/\.(?:css|scss|sass|less|svg|png|jpe?g|gif|webp|avif|ico|json|mp3|mp4|webm|woff2?|ttf|md|mdx|glb|gltf|txt|pdf|wasm)$/i.test(spec)) continue;
      const p = resolveLocal(n, spec.startsWith("/") ? `./${"../".repeat(n.slice(dir.length).split("/").length - 1)}${spec.slice(1)}` : spec, files);
      if (!p) return null;
      queue.push(p);
    }
  }
  return seen;
}

const cap = (s) => s[0].toUpperCase() + s.slice(1);

export function browserKeys({ project, names, files, isClient, lineAt, shown, isTestPath, partial }) {
  const keys = [];
  let gemini; // does anything in the project call Gemini?
  const usesGemini = () => (gemini ??= { firebase: names.some((n) => FIREBASE_AI.test(files.get(n))), any: names.some((n) => GEMINI.test(files.get(n))) });
  const loaded = new Map();
  const isLoaded = (n) => {
    const v = viteConfig(files, n);
    if (!v || partial || !n.startsWith(`${v.dir}src/`)) return true;
    if (!loaded.has(v.dir)) loaded.set(v.dir, loadedFiles(files, project, v.dir));
    const set = loaded.get(v.dir);
    return !set || set.has(n);
  };
  const shapes = KEY_SHAPES.map(([kind, re]) => [kind, new RegExp(re.source, "g")]);
  const anyPaid = new RegExp(PAID_KEY_NAME.source);

  for (const n of names) {
    const isCode = CODE_FILE.test(n);
    if (!isCode && !/\.html?$/.test(n)) continue;
    const raw = files.get(n);
    const hits = shapes.map(([kind, re]) => [kind, [...raw.matchAll(re)]]).filter(([, m]) => m.length);
    const named = isCode && anyPaid.test(raw);
    const sdk = /dangerouslyAllowBrowser/.test(raw);
    if (!hits.length && !named && !sdk) continue;
    const s = project.s(n);
    const client = isCode && isClient(n);
    const add = (k) => keys.push({ sure: true, file: n, ...k, line: lineAt(n, k.index) });
    const deadNote = client && !isLoaded(n) ? "Nothing the app loads imports this file, so it may never reach the browser." : null;

    for (const [kind, all] of hits) {
      let doubt = null, sureHit = null;
      for (const m of all) {
        const i = m.index;
        if (PLACEHOLDER.test(m[0]) || inComment(raw, i) || (isCode && s.code[i] !== raw[i])) continue;
        let why = null;
        if (kind === "a Google API key") {
          const pub = publicGoogleKey(s, i);
          const u = pub && usesGemini();
          // Firebase and Maps keys are public by design. They pay for Gemini only when that API is on for the same
          // project, so they matter when this file (or Firebase's own AI library) calls it.
          if (pub && !GEMINI.test(raw) && !(pub === "firebase" && u.firebase)) {
            if (!u.any) continue;
            why = `It looks like a ${pub === "firebase" ? "Firebase web" : "Google Maps"} key, which is public by design, but this project also calls Gemini: check that the key can't be used for it.`;
          }
        }
        if (/\bplaceholder\s*=\s*\{?\s*["'`][^"'`]*$/i.test(raw.slice(Math.max(0, i - 60), i))) why = "It is the hint text of an input box, so it may be made up.";
        why ??= deadNote;
        if (!why) { sureHit = i; break; }
        doubt ??= { index: i, note: why };
      }
      const id = client ? "key-in-browser" : "key-in-code", severity = client ? "critical" : "high";
      if (sureHit !== null) add({ id, severity, index: sureHit, what: kind });
      else if (doubt) add({ id, severity, index: doubt.index, what: kind, sure: false, note: doubt.note });
    }

    if (client && named) {
      const all = reads(s, PAID_KEY_NAME);
      const vite = all.some((r) => r.how === "process") ? viteConfig(files, n) : null;
      const ships = (r) => r.how !== "process" || !vite || definesProcessEnv(vite.text);
      const real = all.find(ships);
      if (real) add({ id: "key-name-public", severity: "critical", index: real.index, what: `the variable ${shown(real.name)}`, ...(deadNote ? { sure: false, note: deadNote } : {}) });
      else if (all.length) add({ id: "key-name-public", severity: "critical", index: all[0].index, what: `the variable ${shown(all[0].name)}`, sure: false, note: "Vite doesn't put process.env values into the page, so this may be empty in the browser." });
    }
    if (sdk && aiSdkInBrowser(s.code)) add({ id: "ai-sdk-in-browser", severity: "high", index: s.code.search(/dangerouslyAllowBrowser/), what: "an AI SDK set to dangerouslyAllowBrowser", ...(deadNote ? { sure: false, note: deadNote } : {}) });
  }

  return keys.map((k) => {
    const key = { id: k.id, severity: k.severity, file: k.file, line: k.line, what: k.what, ...(k.note ? { note: k.note } : {}) };
    // A key-shaped value in a test file is usually a made-up one for a test, and test files don't run in production:
    // still listed (it may be real), but low, with a prompt that starts from that.
    if (k.id === "key-in-code" && isTestPath(k.file)) {
      return {
        rule: k.id, severity: "low", sure: k.sure, key,
        title: `${k.sure ? "" : "Not sure: "}${cap(k.what)} is written into a test file`,
        prompt: `${k.file} line ${k.line} has something shaped like ${k.what} in a test file. Don't show me the value. If it is a real key, revoke it in the provider's dashboard, make a new one, and keep the new one out of the code. If it is made up for the test, change it so it is plainly fake (put FAKE or TEST in it), so secret scanners and people stop mistaking it for a real key.`,
      };
    }
    const title = k.id === "key-in-browser" ? `${cap(k.what)} is written into code that ships to the browser`
      : k.id === "key-name-public" ? `A paid API key is named so it ships to the browser (${k.what})`
      : k.id === "ai-sdk-in-browser" ? "An AI SDK is set to run in the browser with your key"
      : `${cap(k.what)} is written into the code`;
    const prompt = `${k.file} line ${k.line} has ${k.what}${k.id === "key-in-code" ? " written into this file" : " where the browser can read it"}. Don't show me the value.${k.note ? ` First check this: ${k.note}` : ""} Before you start, tell me to make a new key in the provider's dashboard, put it in a server-side secret, and revoke the old one the same day: anyone may already have a copy. Then make every call that needs it from a server route or edge function that reads the new key and has a limit, and remove the old key from this file. That route must check the user is signed in, or, if visitors use it without signing in, limit each address and the whole app per day.`;
    return { rule: k.id, severity: k.severity, sure: k.sure, title: (k.sure ? "" : "Not sure: ") + title, key, prompt };
  });
}
