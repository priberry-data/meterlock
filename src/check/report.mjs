// Meterlock's three outputs: terminal text, JSON and SARIF 2.1.0. All three are deterministic: the same project gives
// the same bytes (no times, no absolute paths, sorted by code point).
import { QUESTIONS, RULE_IDS, SEVERITIES, shown } from "./analyze.mjs";

export const VERSION = "0.1.3";
const RULE_TEXT = {
  "open-proxy-no-limit": "A public endpoint passes caller-chosen requests to a paid AI API with no limit",
  "public-no-limit": "A public endpoint calls a paid API with no request limit and no spending cap",
  "public-no-budget": "A public endpoint calls a paid API with no spending cap",
  "signed-in-open-proxy": "Any signed-in user can use a paid AI API for anything, with no limit",
  "public-no-rate-limit": "A public endpoint calls a paid API with no request limit",
  "signed-in-no-limit": "Signed-in users can call a paid API with no limit",
  "no-token-cap": "A paid AI call has no fixed cap on output tokens",
  "partial-limit": "A paid API call has a request limit or a spending cap, not both",
  "public-no-bot-check": "A public endpoint that calls a paid API has no bot check",
  "caller-picks-model": "The caller picks the model or writes the whole prompt",
  "callers-own-key": "A public endpoint calls a paid API with the caller's own key",
  "not-billed": "A public endpoint makes a provider request that isn't billed per call",
  "admin-no-limit": "Admins can call a paid API with no limit",
  "server-no-limit": "Only callers with the server's secret can call a paid API; there is no limit",
  "needs-a-look": "Some limits on a paid API call are in code this check can't see",
  "key-in-browser": "A paid API key is written into browser code",
  "key-name-public": "A paid API key is named so it ships to the browser",
  "ai-sdk-in-browser": "An AI SDK is set to run in the browser",
  "key-in-code": "A paid API key is written into the code",
};
const ANSWER = { yes: "yes", no: "NO", unsure: "not sure", "n/a": "-" };

function whereOf(f) {
  return f.endpoint ? `${f.endpoint.file}:${f.endpoint.line}` : `${f.key.file}:${f.key.line}`;
}

export function toJson(result, root) {
  return `${JSON.stringify({
    tool: "meterlock",
    version: VERSION,
    folder: root,
    summary: summary(result),
    findings: result.findings.map((f) => ({
      rule: f.rule,
      severity: f.severity,
      sure: f.sure,
      title: f.title,
      file: f.endpoint?.file ?? f.key.file,
      line: f.endpoint?.line ?? f.key.line,
      ...(f.endpoint ? { kind: f.endpoint.kind, provider: f.endpoint.provider, via: f.endpoint.via, answers: f.endpoint.answers, notes: f.endpoint.notes } : f.key.note ? { notes: [f.key.note] } : {}),
      prompt: f.prompt,
    })),
    endpoints: result.endpoints.map((e) => ({ file: e.file, line: e.line, kind: e.kind, provider: e.provider, via: e.via, status: e.status, answers: e.answers })),
    oldCopies: result.oldCopies,
    unconnected: result.unconnected.map((c) => ({ file: c.file, line: c.line, provider: c.provider })),
    skipped: result.stats.skipped,
  }, null, 2)}\n`;
}

export function summary(result) {
  const s = { endpoints: result.endpoints.length, clear: result.endpoints.filter((e) => e.status === "clear").length, files: result.stats.files, partial: result.stats.skipped.length > 0 };
  for (const sev of SEVERITIES) s[sev] = result.findings.filter((f) => f.severity === sev && f.sure).length;
  s.notSure = result.findings.filter((f) => !f.sure).length;
  return s;
}

export function toSarif(result) {
  const ids = [...RULE_IDS.map((r) => r.id), "needs-a-look", "key-in-browser", "key-name-public", "ai-sdk-in-browser", "key-in-code"];
  const level = (f) => (!f.sure ? "note" : f.severity === "critical" || f.severity === "high" ? "error" : f.severity === "medium" ? "warning" : "note");
  return `${JSON.stringify({
    $schema: "https://json.schemastore.org/sarif-2.1.0.json",
    version: "2.1.0",
    runs: [{
      tool: { driver: { name: "Meterlock", version: VERSION, informationUri: "https://priberry.com", rules: ids.map((id) => ({ id: `meterlock/${id}`, shortDescription: { text: RULE_TEXT[id] } })) } },
      results: result.findings.map((f) => ({
        ruleId: `meterlock/${f.rule}`,
        level: level(f),
        message: { text: `${f.title}.${f.endpoint ? ` ${f.endpoint.notes.join(" ")}` : f.key.note ? ` ${f.key.note}` : ""}`.trim() },
        locations: [{ physicalLocation: { artifactLocation: { uri: f.endpoint?.file ?? f.key.file }, region: { startLine: f.endpoint?.line ?? f.key.line } } }],
        properties: { severity: f.severity, sure: f.sure, fixPrompt: f.prompt },
      })),
    }],
  }, null, 2)}\n`;
}

export function toText(result, root, { color = false, prompts = true } = {}) {
  const c = (code, s) => (color ? `\x1b[${code}m${s}\x1b[0m` : s);
  const sevColor = { critical: "1;31", high: "31", medium: "33", low: "36" };
  const out = [];
  const s = summary(result);
  out.push(`Meterlock ${VERSION}: ${s.endpoints} paid API call${s.endpoints === 1 ? "" : "s"} found in ${s.files} file${s.files === 1 ? "" : "s"} (${shown(root)})`);
  out.push("");
  if (!result.findings.length && !s.endpoints) out.push("No route that calls a paid AI API was found. That doesn't mean there is none: see \"What it can't see\" in the README.");
  for (const f of result.findings) {
    const label = f.sure ? f.severity.toUpperCase() : "NOT SURE";
    out.push(`${c(f.sure ? sevColor[f.severity] : "35", label.padEnd(9))} ${shown(f.title)}`);
    const e = f.endpoint;
    if (e) {
      out.push(`          ${shown(whereOf(f))}  (${e.kind}${e.via ? `, calls ${shown(e.via)}` : ""})`);
      out.push(`          ${QUESTIONS.map(([k, l]) => `${l}: ${ANSWER[e.answers[k]]}`).join("   ")}`);
      for (const n of e.notes) out.push(`          - ${shown(n)}`);
    } else {
      out.push(`          ${shown(whereOf(f))}`);
      if (f.key.note) out.push(`          - ${shown(f.key.note)}`);
    }
    if (prompts) {
      out.push("          Fix: paste this into your coding agent:");
      for (const line of f.prompt.split("\n")) out.push(`            ${shown(line)}`);
    }
    out.push("");
  }
  const clear = result.endpoints.filter((e) => e.status === "clear");
  if (clear.length) {
    out.push(`Paid API calls with every check found in the code (${clear.length}):`);
    for (const e of clear) out.push(`  ${shown(e.file)}:${e.line}  (${e.kind}, ${e.providerLabel})`);
    out.push("");
  }
  if (result.unconnected.length) {
    out.push(`Paid API calls with no route found that leads to them (${result.unconnected.length}). A script or a job is fine; if a page or an app can reach one, check it by hand:`);
    for (const u of result.unconnected.slice(0, 20)) out.push(`  ${shown(u.file)}:${u.line}  (${u.providerLabel})`);
    if (result.unconnected.length > 20) out.push(`  and ${result.unconnected.length - 20} more`);
    out.push("");
  }
  if (result.oldCopies.length) {
    out.push(`Old copies, not checked (${result.oldCopies.length}). If one of these is still online, check it on its own:`);
    for (const f of result.oldCopies.slice(0, 20)) out.push(`  ${shown(f)}`);
    if (result.oldCopies.length > 20) out.push(`  and ${result.oldCopies.length - 20} more`);
    out.push("");
  }
  if (result.stats.skipped.length) {
    out.push(`Not read (${result.stats.skipped.length}), so this answer is partial:`);
    for (const k of result.stats.skipped.slice(0, 20)) out.push(`  ${shown(k.path)}: ${k.why}`);
    out.push("");
  }
  out.push(`Summary: ${s.critical} critical, ${s.high} high, ${s.medium} medium, ${s.low} low, ${s.notSure} not sure.`);
  out.push("Meterlock reads code only. It can't see dashboard spending limits, a gateway in front of the app, or code it didn't read.");
  return `${out.join("\n")}\n`;
}
