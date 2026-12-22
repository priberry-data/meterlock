// A small reader for the shape of a JavaScript or TypeScript file: where comments and strings are, which bracket closes
// which, where each function starts and ends, what each `if` guards, and what each variable was set to. It isn't a full
// parser and doesn't try to be: when a shape isn't recognised it reports nothing, and the caller falls back.
//
// Everything here is linear or bounded, because the text may be written to be slow.

const isId = (c) => (c >= "a" && c <= "z") || (c >= "A" && c <= "Z") || (c >= "0" && c <= "9") || c === "_" || c === "$";
const isWs = (c) => c === " " || c === "\n" || c === "\t" || c === "\r";
const REGEX_AFTER = new Set("(,=:[!&|?{;+*%~^".split(""));
const WORD_BEFORE_REGEX = new Set(["return", "typeof", "case", "in", "of", "do", "else", "void", "delete", "await"]);
const WORD_BEFORE_STRING = new Set(["return", "typeof", "case", "in", "of", "from", "import", "else", "default", "await"]);

function wordBefore(text, i) {
  let e = i;
  while (e > 0 && isWs(text[e - 1])) e--;
  let s = e;
  while (s > 0 && e - s < 40 && isId(text[s - 1])) s--;
  return text.slice(s, e);
}

function blank(text, ranges) {
  const out = [];
  let at = 0;
  for (const [a, b] of ranges) {
    if (b <= a) continue;
    out.push(text.slice(at, a), text.slice(a, b).replace(/[^\n]/g, " "));
    at = b;
  }
  out.push(text.slice(at));
  return out.join("");
}

/** scan(text) -> { code, bare }: code has comments blanked; bare has comments and the insides of strings blanked. Same
 *  length as the text, newlines kept, so every position still matches. Code inside `${ }` stays in both. */
export function scan(text) {
  const n = text.length;
  const comments = [], hidden = [];
  const tmpl = []; // brace depth inside each open ${ }
  let i = 0, last = "", inTemplate = false, from = 0;
  while (i < n) {
    const c = text[i];
    if (inTemplate) {
      if (c === "\\") { i += 2; continue; }
      if (c === "`") { hidden.push([from, i]); inTemplate = false; last = "`"; i++; continue; }
      if (c === "$" && text[i + 1] === "{") { hidden.push([from, i + 2]); tmpl.push(0); inTemplate = false; last = "("; i += 2; continue; }
      i++;
      continue;
    }
    if (isWs(c)) { i++; continue; }
    const d = text[i + 1];
    if (c === "/" && d === "/") {
      let e = text.indexOf("\n", i);
      if (e < 0) e = n;
      comments.push([i, e]); hidden.push([i, e]);
      i = e;
      continue;
    }
    if (c === "/" && d === "*") {
      const end = text.indexOf("*/", i + 2);
      const e = end < 0 ? n : end + 2;
      comments.push([i, e]); hidden.push([i, e]);
      i = e;
      continue;
    }
    if (c === "'" || c === '"') {
      // An apostrophe inside a word (don't) is text on a page, not a string.
      if (c === "'" && i > 0 && isId(text[i - 1]) && d && isId(d) && !WORD_BEFORE_STRING.has(wordBefore(text, i))) { i++; continue; }
      let e = i + 1;
      while (e < n && text[e] !== c && text[e] !== "\n") e += text[e] === "\\" ? 2 : 1;
      e = Math.min(e, n);
      hidden.push([i + 1, e]);
      last = c;
      i = e + 1;
      continue;
    }
    if (c === "`") { inTemplate = true; from = i + 1; i++; continue; }
    if (c === "/" && d !== ">" && (REGEX_AFTER.has(last) || last === "" || (last === ">" && text.slice(Math.max(0, i - 40), i).trimEnd().endsWith("=>")) || (isId(last) && WORD_BEFORE_REGEX.has(wordBefore(text, i))))) {
      let e = i + 1, cls = false;
      while (e < n && text[e] !== "\n" && (cls || text[e] !== "/")) {
        if (text[e] === "\\") e++;
        else if (text[e] === "[") cls = true;
        else if (text[e] === "]") cls = false;
        e++;
      }
      if (e < n && text[e] === "/") { hidden.push([i + 1, e]); last = "/"; i = e + 1; continue; }
    }
    if (tmpl.length) {
      if (c === "{") tmpl[tmpl.length - 1]++;
      else if (c === "}" && tmpl[tmpl.length - 1]-- === 0) { tmpl.pop(); hidden.push([i, i]); inTemplate = true; from = i; i++; continue; }
    }
    last = c;
    i++;
  }
  if (inTemplate) hidden.push([from, n]);
  return { code: blank(text, comments), bare: blank(text, hidden) };
}

const KEYWORD = new Set(["if", "for", "while", "switch", "catch", "with", "function", "return", "await", "typeof", "new", "else", "do", "throw", "super", "import", "case", "in", "of", "void", "delete", "yield"]);
const MODIFIER = new Set(["async", "static", "public", "private", "protected", "override", "readonly", "get", "set"]);

export class Structure {
  constructor(text) {
    const { code, bare } = scan(text);
    this.code = code;
    this.bare = bare;
    this.#brackets();
  }

  #brackets() {
    const { bare } = this;
    const n = bare.length;
    const match = (this.match = new Int32Array(n).fill(-1));
    const stack = [], open = { "(": 0, "[": 0, "{": 0 }, of = { ")": "(", "]": "[", "}": "{" };
    for (let i = 0; i < n; i++) {
      const c = bare[i];
      if (c === "(" || c === "[" || c === "{") { stack.push(i); open[c]++; } else if (c === ")" || c === "]" || c === "}") {
        const want = of[c];
        if (!open[want]) continue;
        while (stack.length) {
          const o = stack.pop();
          open[bare[o]]--;
          if (bare[o] === want) { match[o] = i; match[i] = o; break; }
        }
      }
    }
    // Matched pairs only, in order, each with its parent.
    const opens = (this.opens = []), parents = (this.parents = []);
    const up = [];
    for (let i = 0; i < n; i++) {
      if (match[i] > i) {
        while (up.length && match[opens[up[up.length - 1]]] < i) up.pop();
        opens.push(i);
        parents.push(up.length ? up[up.length - 1] : -1);
        up.push(opens.length - 1);
      }
    }
  }

  /** The brackets around position i, innermost first, as positions of the opening bracket. */
  *around(i) {
    let lo = 0, hi = this.opens.length - 1, k = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (this.opens[mid] < i) { k = mid; lo = mid + 1; } else hi = mid - 1;
    }
    while (k >= 0) {
      if (this.match[this.opens[k]] >= i) yield this.opens[k];
      k = this.parents[k];
    }
  }

  next(i) { while (i < this.bare.length && isWs(this.bare[i])) i++; return i; }
  prev(i) { while (i >= 0 && isWs(this.bare[i])) i--; return i; }
  wordEndingAt(i) {
    let s = i;
    while (s >= 0 && i - s < 200 && isId(this.bare[s])) s--;
    return this.bare.slice(s + 1, i + 1);
  }

  /** The dotted name before an opening bracket: fetch, app.post, supabase.auth.getUser. "" when there is none. */
  callee(open) {
    let i = this.prev(open - 1);
    if (this.bare[i] === ">") {
      const lt = this.bare.lastIndexOf("<", i);
      if (lt < 0 || i - lt > 200) return "";
      i = this.prev(lt - 1);
    }
    let out = "";
    for (let steps = 0; steps < 12; steps++) {
      const w = this.wordEndingAt(i);
      if (!w) return this.bare[i] === ")" && out ? `().${out}` : out;
      out = out ? `${w}.${out}` : w;
      this.calleeAt = i - w.length + 1;
      let p = this.prev(i - w.length);
      if (this.bare[p] !== ".") return out;
      p = this.prev(p - 1);
      if (this.bare[p] === "?" || this.bare[p] === "!") p = this.prev(p - 1);
      if (this.bare[p] === ")" && this.match[p] >= 0) return `().${out}`;
      i = p;
    }
    return out;
  }

  /** Where the expression starting at i ends: at a comma, a semicolon, a closing bracket, or a line that stops. */
  exprEnd(i) {
    const { bare, match } = this;
    const n = bare.length;
    let last = "";
    // Text made of nested unfinished expressions would be read once per level: after enough of that, stop early.
    this.work ??= 20 * n + 200_000;
    for (; i < n; i++) {
      if (this.work-- < 0) return i;
      const c = bare[i];
      if (c === "(" || c === "[" || c === "{") {
        if (match[i] < 0) return i;
        i = match[i];
        last = ")";
        continue;
      }
      if (c === "," || c === ";" || c === ")" || c === "]" || c === "}") return i;
      if (c === "\n") {
        const p = this.next(i);
        if (p >= n) return i;
        if (last && !"=+-*/&|?:<(,!".includes(last) && !".?:+*/&|=<>,)-".includes(bare[p]) && !WORD_BEFORE_REGEX.has(this.wordEndingAt(this.prev(i)))) return i;
        i = p - 1;
        continue;
      }
      if (c === "=" && bare[i + 1] === ">" && this.arrowEnds?.has(i)) return this.arrowEnds.get(i);
      if (!isWs(c)) last = c;
    }
    return n;
  }

  // After a parameter list: the { of the body, or the => of an arrow, past any return type.
  #afterParams(close, arrow) {
    const { bare, match } = this;
    let p = this.next(close + 1);
    if (arrow ? bare[p] === "=" && bare[p + 1] === ">" : bare[p] === "{") return p;
    if (bare[p] !== ":") return -1;
    let last = ":";
    for (let steps = 0; steps < 400 && ++p < bare.length; steps++) {
      const c = bare[p];
      if (isWs(c)) continue;
      if (c === "{") {
        if (!":|&<,([=".includes(last)) return arrow ? -1 : p;
        if (match[p] < 0) return -1;
        p = match[p];
      } else if (c === "(" || c === "[") {
        if (match[p] < 0) return -1;
        p = match[p];
      } else if (c === "=" && bare[p + 1] === ">") {
        if (arrow) return p;
        p++;
      } else if (c === ";" || c === ")" || c === "}" || c === "=" || c === "?") return -1;
      last = c;
    }
    return -1;
  }

  // What a function (or a call) at `start` is assigned to.
  #nameAt(start) {
    const { bare } = this;
    const p = this.prev(start - 1);
    const c = bare[p];
    if (c === "=" && !"=!<>".includes(bare[p - 1])) {
      const m = /(?:\b(?:const|let|var)\s+)?([\w$.]+)\s*[?!]?\s*(?::[^=;{}]{0,150})?$/.exec(bare.slice(Math.max(0, p - 200), p));
      return m ? { name: m[1].split(".").pop(), full: m[1], how: "var" } : null;
    }
    if (c === ":") {
      const m = /([\w$]+)["']?\s*$/.exec(this.code.slice(Math.max(0, p - 80), p));
      return m ? { name: m[1], full: m[1], how: "prop" } : null;
    }
    if (c === "(" || c === ",") {
      for (const o of this.around(start)) return bare[o] === "(" ? { name: null, how: "arg", argOf: o } : null;
    }
    if (/\bdefault$/.test(bare.slice(Math.max(0, p - 7), p + 1))) return { name: "default", full: "default", how: "default" };
    return null;
  }

  get functions() {
    if (this._fns) return this._fns;
    const { bare, match } = this;
    const fns = [];
    const add = (start, paramsOpen, paramsClose, bodyStart, end, own, single = false) => {
      let s = start;
      const w = this.prev(start - 1);
      if (this.wordEndingAt(w) === "async") s = w - 4;
      const at = own?.how === "method" ? null : this.#nameAt(s);
      const f = { start: s, paramsOpen, paramsClose, single, bodyStart, end, name: own?.name ?? at?.name ?? null, how: own?.how ?? at?.how ?? "none", full: own?.name ?? at?.full ?? null, argOf: at?.argOf ?? -1, parent: null };
      if (own?.how === "decl" && at?.how === "default") f.isDefault = true;
      if (at?.how === "default") f.isDefault = true;
      if (at?.full && /^(?:module\.)?exports\./.test(at.full)) f.exportedAs = at.name;
      if (at?.full === "module.exports") f.isDefault = true;
      fns.push(f);
    };
    for (const m of bare.matchAll(/(?<![\w$.])function(?![\w$])/g)) {
      let p = this.next(m.index + 8);
      if (bare[p] === "*") p = this.next(p + 1);
      const w = /^[\w$]{0,200}/.exec(bare.slice(p, p + 200))[0];
      p = this.next(p + w.length);
      if (bare[p] === "<") { const gt = bare.indexOf("(", p); if (gt < 0 || gt - p > 300) continue; p = gt; }
      if (bare[p] !== "(" || match[p] < 0) continue;
      const body = this.#afterParams(match[p], false);
      if (body < 0 || match[body] < 0) continue;
      add(m.index, p, match[p], body, match[body] + 1, w ? { name: w, how: "decl" } : null);
    }
    // Arrows, last first, so an arrow inside another's body is already known.
    const typed = new Map();
    for (const o of this.opens) if (bare[o] === "(" && bare[this.next(match[o] + 1)] === ":") { const a = this.#afterParams(match[o], true); if (a >= 0 && !typed.has(a)) typed.set(a, o); }
    this.arrowEnds = new Map();
    const arrows = [...bare.matchAll(/=>/g)].map((m) => m.index).reverse();
    for (const a of arrows) {
      let open, close, single = false;
      const q = this.prev(a - 1);
      if (typed.has(a)) { open = typed.get(a); close = match[open]; } else if (bare[q] === ")" && match[q] >= 0) { open = match[q]; close = q; } else {
        const w = this.wordEndingAt(q);
        if (!w) continue;
        open = q - w.length; close = q + 1; single = true;
      }
      const b = this.next(a + 2);
      let end;
      if (bare[b] === "{") { if (match[b] < 0) continue; end = match[b] + 1; } else end = this.exprEnd(b);
      this.arrowEnds.set(a, end);
      add(single ? open + 1 : open, open, close, b, end, null, single);
    }
    // Methods: name(...) { in a class or an object.
    for (const o of this.opens) {
      if (bare[o] !== "(") continue;
      const e = this.prev(o - 1);
      const name = this.wordEndingAt(e);
      if (!name || KEYWORD.has(name)) continue;
      let s = e - name.length + 1, p = this.prev(s - 1);
      for (let k = 0; k < 4; k++) {
        const w = this.wordEndingAt(p);
        if (!MODIFIER.has(w)) break;
        s = p - w.length + 1;
        p = this.prev(s - 1);
      }
      if (p >= 0 && !"{};,)*".includes(bare[p])) continue;
      const body = this.#afterParams(match[o], false);
      if (body < 0 || match[body] < 0) continue;
      let holder = "";
      for (const h of this.around(o)) { holder = bare[h]; break; }
      if (holder !== "{") continue;
      add(s, o, match[o], body, match[body] + 1, { name, how: "method" });
    }
    fns.sort((x, y) => x.start - y.start || y.end - x.end);
    const up = [];
    for (const f of fns) {
      while (up.length && up[up.length - 1].end <= f.start) up.pop();
      f.parent = up.length ? up[up.length - 1] : null;
      up.push(f);
      // const POST = withAuth(async (req) => ...) at the top of a file: the function goes by the name POST.
      if (f.how === "arg" && !f.parent) {
        let o = f.argOf;
        for (let k = 0; k < 4 && o >= 0; k++) {
          this.callee(o);
          const at = this.#nameAt(this.calleeAt);
          if (at?.how === "arg") { o = at.argOf; continue; }
          if (at && (at.how === "var" || at.how === "default")) {
            Object.assign(f, { name: at.name, full: at.full, wrapped: true });
            if (at.how === "default" || at.full === "module.exports") f.isDefault = true;
            if (/^(?:module\.)?exports\./.test(at.full)) f.exportedAs = at.name;
          }
          break;
        }
      }
    }
    this._fns = fns;
    return fns;
  }

  fnAt(i) {
    const fns = this.functions;
    let lo = 0, hi = fns.length - 1, k = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (fns[mid].start <= i) { k = mid; lo = mid + 1; } else hi = mid - 1;
    }
    let f = k < 0 ? null : fns[k];
    while (f && f.end <= i) f = f.parent;
    return f;
  }

  /** Parameters as text, split at the top level. */
  params(f) { return !f.single ? this.args(f.paramsOpen).map(([a, b]) => this.code.slice(a, b).trim()) : [this.code.slice(f.paramsOpen + 1, f.paramsClose).trim()]; }

  /** The arguments of the call whose ( is at open, as [start, end] ranges. */
  args(open) {
    const { bare, match } = this;
    const close = match[open];
    const out = [];
    if (close < 0) return out;
    let from = open + 1;
    for (let i = from; i <= close && out.length < 60; i++) {
      const c = bare[i];
      if (i === close || c === ",") {
        if (bare.slice(from, i).trim()) out.push([this.next(from), i]);
        from = i + 1;
      } else if ((c === "(" || c === "[" || c === "{") && match[i] > 0) i = match[i];
    }
    return out;
  }

  get ifs() {
    if (this._ifs) return this._ifs;
    const { bare, match } = this;
    const out = [];
    for (const m of bare.matchAll(/(?<![\w$.])if(?![\w$])/g)) {
      const o = this.next(m.index + 2);
      if (bare[o] !== "(" || match[o] < 0) continue;
      const b = this.next(match[o] + 1);
      const end = bare[b] === "{" ? (match[b] < 0 ? -1 : match[b]) : this.exprEnd(b);
      if (end < 0) continue;
      let elseEnd = -1;
      const e = this.next(end + (bare[b] === "{" || bare[end] === ";" ? 1 : 0));
      if (/^else(?![\w$])/.test(bare.slice(e, e + 5))) { const eb = this.next(e + 4); elseEnd = bare[eb] === "{" && match[eb] > 0 ? match[eb] : this.exprEnd(eb); }
      out.push({ start: m.index, cond: [o + 1, match[o]], body: [b, end], elseBody: elseEnd < 0 ? null : [e, elseEnd] });
    }
    this._ifs = out;
    return out;
  }

  // What opened a { block: "if", "else", "try", "catch", "for", "switch", "function", "" (a plain block or an object).
  blockKind(open) {
    if (!this._bodies) this._bodies = new Set(this.functions.map((f) => f.bodyStart));
    if (this._bodies.has(open)) return "function";
    const p = this.prev(open - 1);
    if (this.bare[p] === ")" && this.match[p] >= 0) { const w = this.wordEndingAt(this.prev(this.match[p] - 1)); return w === "while" ? "for" : KEYWORD.has(w) ? w : ""; }
    const w = this.wordEndingAt(p);
    return ["else", "try", "finally", "do", "catch"].includes(w) ? w : "";
  }

  /**
   * Does the code at i always run before `to` is reached? "yes"; "maybe" when it sits in a branch, a loop, a catch or a
   * callback; "no" when it is inside another function that is only defined here.
   */
  runsBefore(i, to) {
    let f = this.fnAt(i), out = "yes";
    while (f && !(f.start <= to && to < f.end)) {
      if (f.how !== "arg" || f.wrapped) return "no";
      out = "maybe";
      f = f.parent;
    }
    for (const o of this.around(i)) {
      if (this.bare[o] !== "{") continue;
      const holdsTo = this.match[o] > to;
      const k = this.blockKind(o);
      if (holdsTo) {
        // Two cases of one switch: the first doesn't guard the second.
        if (k === "switch" && /(?<![\w$.])(?:case|default)(?![\w$])/.test(this.bare.slice(i, to))) out = "maybe";
        continue;
      }
      if (["if", "else", "for", "switch", "catch"].includes(k)) out = "maybe";
    }
    if (out === "yes") for (const s of this.ifs) {
      if (s.start > i) break;
      const inBody = s.body[0] <= i && i < s.body[1] && !(s.body[0] <= to && to < s.body[1]);
      const inElse = s.elseBody && s.elseBody[0] <= i && i < s.elseBody[1] && !(s.elseBody[0] <= to && to < s.elseBody[1]);
      if (inBody || inElse) return "maybe";
    }
    return out;
  }

  /** Every const, let and var: { names, defaults, lhs, start, init: [start, end] }. */
  get decls() {
    if (this._decls) return this._decls;
    void this.functions; // exprEnd uses the arrows
    const { bare, match } = this;
    const out = [];
    for (const m of bare.matchAll(/(?<![\w$.])(?:const|let|var)(?=[\s{[])/g)) {
      let p = this.next(m.index + m[0].length);
      for (let k = 0; k < 20; k++) {
        const s = p;
        let names = [];
        const defaults = new Map();
        if (bare[p] === "{" || bare[p] === "[") {
          if (match[p] < 0) break;
          for (const x of bare.slice(p, Math.min(match[p] + 1, p + 4000)).matchAll(/(?<![\w$.])([A-Za-z_$][\w$]*)\s{0,40}(:|=[^,}\n]{0,300})?/g)) {
            if (x[2] === ":") continue;
            names.push(x[1]);
            if (x[2]) defaults.set(x[1], this.code.slice(p + x.index + x[0].length - x[2].length + 1, p + x.index + x[0].length).trim());
          }
          p = match[p] + 1;
        } else {
          const w = /^[\w$]+/.exec(bare.slice(p, p + 200))?.[0];
          if (!w) break;
          names = [w];
          p += w.length;
        }
        // Past a type, to the =.
        let q = this.next(p), ok = false;
        for (let steps = 0; steps < 400 && q < bare.length; steps++, q++) {
          const c = bare[q];
          if (c === "=" && bare[q + 1] !== ">") { ok = true; break; }
          if (c === "=") { q++; continue; }
          if (c === ";" || c === ")" || c === "}") break;
          if (c === "," && bare[this.next(p)] !== ":") break;
          if ((c === "{" || c === "(" || c === "[") && match[q] > 0) q = match[q];
          if (c === "\n" && bare[this.next(p)] !== ":") break;
        }
        if (!ok) { out.push({ names, defaults, start: s, init: null }); break; }
        const a = this.next(q + 1), b = this.exprEnd(a);
        out.push({ names, defaults, start: s, init: [a, b], pattern: bare[s] === "{" || bare[s] === "[" });
        if (bare[b] !== ",") break;
        p = this.next(b + 1);
      }
    }
    this._decls = out;
    this._byName = new Map();
    for (const d of out) for (const n of d.names) { if (!this._byName.has(n)) this._byName.set(n, []); this._byName.get(n).push(d); }
    return out;
  }

  /** The declaration of `name` that the code at `at` sees: the nearest one in a function around it, or at the top. */
  declOf(name, at) {
    void this.decls;
    let best = null, depth = -1;
    for (const d of this._byName.get(name) ?? []) {
      const f = this.fnAt(d.start);
      if (f && !(f.start <= at && at < f.end)) continue;
      let k = 0;
      for (let x = f; x; x = x.parent) k++;
      if (k > depth || (k === depth && d.start < at)) { best = d; depth = k; }
    }
    return best;
  }

  /** Later assignments: name = x, name ||= x, name ??= x. The first 20 of each name. */
  assignments(name) {
    if (!this._assigned) {
      void this.decls;
      const starts = new Set(this.decls.map((d) => d.start));
      this._assigned = new Map();
      for (const m of this.bare.matchAll(/(?<![\w$.])([A-Za-z_$][\w$]*)\s{0,20}(?:\|\||\?\?|&&)?=(?![=>])/g)) {
        if (starts.has(m.index)) continue;
        const list = this._assigned.get(m[1]) ?? [];
        if (list.length >= 20) continue;
        const a = this.next(m.index + m[0].length);
        list.push([a, this.exprEnd(a)]);
        this._assigned.set(m[1], list);
      }
    }
    return this._assigned.get(name) ?? [];
  }
}
