#!/usr/bin/env node
// meterlock check [folder] [--json | --sarif] [--fail-on critical|high|medium|low|never] [--strict] [--no-prompts]
// Reads the folder's code and reports every server-side call to a paid AI API that strangers could use to run up a
// bill. It never runs the project's code and never calls any API.
//
// Exit codes: 0 nothing at or above --fail-on (default high); 1 something is; 2 bad usage the folder can't be read, or it has no code.
// "Not sure" findings don't change the exit code unless --strict is given.
import path from "node:path";
import { analyze, SEVERITIES } from "../src/check/analyze.mjs";
import { readFolder } from "../src/check/read.mjs";
import { toJson, toSarif, toText, VERSION } from "../src/check/report.mjs";

const HELP = `Meterlock ${VERSION}: find the places where strangers can run up your AI bill.

Usage: meterlock check [folder] [options]

Options:
  --json             JSON output
  --sarif            SARIF 2.1.0 output (for GitHub code scanning)
  --fail-on <level>  exit 1 when a finding at this level or worse is found: critical, high (default), medium, low, never
  --strict           count "not sure" findings toward --fail-on
  --no-prompts       leave the fix prompts out of the terminal output
  --help, --version
`;

function main(argv) {
  const args = argv.slice(2);
  if (args.includes("--help") || args.includes("-h") || args.length === 0) return { out: HELP, code: args.length ? 0 : 2 };
  if (args.includes("--version")) return { out: `${VERSION}\n`, code: 0 };
  if (args[0] !== "check") return { err: `Unknown command: ${String(args[0]).slice(0, 40)}\n\n${HELP}`, code: 2 };
  let folder = ".", format = "text", failOn = "high", strict = false, prompts = true;
  for (let i = 1; i < args.length; i++) {
    const a = args[i];
    if (a === "--json") format = "json";
    else if (a === "--sarif") format = "sarif";
    else if (a === "--strict") strict = true;
    else if (a === "--no-prompts") prompts = false;
    else if (a === "--fail-on") {
      failOn = args[++i];
      if (![...SEVERITIES, "never"].includes(failOn)) return { err: "--fail-on takes critical, high, medium, low or never\n", code: 2 };
    } else if (a.startsWith("-")) return { err: `Unknown option: ${a.slice(0, 40)}\n`, code: 2 };
    else folder = a;
  }
  let read;
  try {
    read = readFolder(path.resolve(folder));
  } catch (e) {
    return { err: `Can't read ${folder}: ${e.code ?? e.message}\n`, code: 2 };
  }
  if (read.nested?.length) {
    const shown = read.nested.slice(0, 5).join(", ") + (read.nested.length > 5 ? `, and ${read.nested.length - 5} more` : "");
    process.stderr.write(`Skipped ${read.nested.length} folder${read.nested.length === 1 ? "" : "s"} with their own git checkout (separate projects or worktrees): ${shown}. Check one directly to include it.\n`);
  }
  if (read.ignored) process.stderr.write(`Skipped ${read.ignored} code file${read.ignored === 1 ? "" : "s"} that git ignores. Committed files are always read.\n`);
  // An empty or wrong folder must never look like a clean result.
  if (!(read.files.size ?? Object.keys(read.files).length)) return { err: `No code files found in ${folder}, so nothing was checked. Give the folder that holds your app.\n`, code: 2 };
  const result = analyze(read.files, { skipped: read.skipped });
  // The folder as given, with forward slashes, so the output is the same on every system.
  const shownRoot = folder.split(path.sep).join("/");
  const out = format === "json" ? toJson(result, shownRoot) : format === "sarif" ? toSarif(result) : toText(result, shownRoot, { color: process.stdout.isTTY && !process.env.NO_COLOR, prompts });
  const bar = failOn === "never" ? -1 : SEVERITIES.indexOf(failOn);
  const failing = result.findings.some((f) => (f.sure || strict) && SEVERITIES.indexOf(f.severity) <= bar);
  return { out, code: failing ? 1 : 0 };
}

const { out, err, code } = main(process.argv);
if (out) process.stdout.write(out);
if (err) process.stderr.write(err);
process.exitCode = code;
