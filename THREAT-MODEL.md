# Meterlock threat model

Last reviewed 22 Dec 2026. This covers both parts: the code check (`meterlock check`) and the middleware
(`src/middleware/`).

## What it protects

The owner's money: the credit or card behind a paid AI API key, or another API billed per call (SMS, email).
The attacker wants to spend it. That could be a bot looping a public route, a person using the app as a free AI
proxy, or a signed-in user with a script.

## The middleware

| ID | Threat | What stops it | Test |
| --- | --- | --- | --- |
| BG-1 | Many calls at once all pass a check-then-add budget test and overspend | `reserve()` checks and adds in one step in every store marked atomic: one SQL statement (Supabase), one Lua script (Redis), one object with a queue (Durable Object), no await between read and write (memory) | `budget race:` tests, 40 calls at once against a 5-call budget, for each store; a KV control shows the same harness catches a racy store. For Upstash this proves only that the client never checks then adds: the fake server copies the Lua script's results in JavaScript, and the Lua itself hasn't run yet. The SQL has run on a real Postgres (see Open) |
| BG-2 | A store that can't add atomically (Cloudflare KV) is used for budgets and overspends under load | `createGuard` refuses a store not marked `atomic: true` unless `acceptRaces: true` is set | `a store that can't add atomically is refused` |
| BG-3 | The budget store is down, slow, or answers nonsense, and the call goes ahead unlimited | Fail closed: any throw, a timeout (`storeTimeoutMs`, default 2 s), a non-2xx answer or an unreadable answer means 503 and no call | `fail closed:` tests (error, garbage, hang, unreachable address, wrong key, NaN) |
| BG-4 | The server clock jumps back, reopening a spent day or request window | The guard keeps the latest time it has seen and never goes back; a clock that gives no usable time means 503 | `clock moving backwards` tests |
| BG-5 | A caller forges an IP header to get a fresh per-IP bucket | Only the platform's own header is read (`CF-Connecting-IP`, `x-vercel-forwarded-for`, `x-nf-client-connection-ip`), and the platform must be named in config, never guessed. On Node: the socket address, or the right-most `X-Forwarded-For` entry past your own proxies. With no trusted address, anonymous callers share one bucket and signed-in callers get the per-user limit only | `spoofed IP` tests, `no trusted address (Supabase)` |
| BG-6 | A caller rotates through an IPv6 /64 | IPv6 is counted per /64 | `IPv6 addresses share a /64 bucket` |
| BG-7 | A caller picks the priciest model or asks for 100,000 output tokens, or `n: 50` | Model allow-list; `max_tokens` (and the other providers' names for it) lowered to the cap or set; `n` held at 1 | `models outside the list`, `max_tokens is lowered` |
| BG-8 | A huge body costs input tokens, or memory to read | `content-length` checked first; the stream is read with a running count and cut off past `maxBodyBytes`, whatever the header said | `an oversized body is refused` |
| BG-9 | A caller cuts the connection to get the reservation back | With no usage given, the reservation stays spent; `settle` works once | `settle charges the real usage` |
| BG-10 | A timing side channel on a service key | Both values are hashed with SHA-256 and the hashes compared with no early exit; keys must be at least 16 characters | `service keys` |
| BG-11 | The Supabase counters table is read or changed from the browser | Row Level Security on with no policies; table and functions revoked from `anon` and `authenticated`; `search_path` set empty in the functions | Not tested against a real Postgres yet (see "Open" below) |
| BG-12 | A bot check that hangs or throws lets the call through | Anything but `true` within the time limit means 403 | `bot check: false, a throw or a timeout refuses` |

The middleware can't stop these. They are listed in the README:

- many accounts from one person (`totalDaily` caps the damage)
- routes the middleware isn't in front of
- a key that has already leaked

## The check

| ID | Threat | What stops it | Test |
| --- | --- | --- | --- |
| BC-1 | A false "clear" when sign-in or a limit is in code the check can't read | An imported helper (one with a sign-in-sounding name, or any imported function handed the request), a wrapper, Next.js `middleware.ts` or `proxy.ts`, a hand-written limit, or Express middleware from elsewhere makes the answer "not sure". A route is clear only when every answer is a "yes" found in the files read. "Not sure" findings are shown as such and fail CI under `--strict` | `'not sure', never clear` tests (5 shapes) |
| BC-1b | A check that runs but doesn't stop anything taken for a guard | A sign-in check counts only when an `if` tests what it returned and then returns or throws; Meterlock's gate counts only when `if (!gate.ok) return` follows it | `an if that tests something other than the sign-in result`, `Meterlock's gate counts only when its answer is checked` |
| BC-2 | Supabase `verify_jwt` taken for sign-in | It isn't counted: the public anon key passes it | `verify_jwt on its own isn't sign-in` |
| BC-3 | Running the project's code while checking it | The check reads text only: no `import`, `require` or `eval` on project files, and no config file is loaded. The only child process is git (BC-10) | `the check never runs project code` (marker file) |
| BC-4 | Links that point out of the folder, or loop | Links and junctions are never followed | `hostile: links` |
| BC-5 | Huge, binary or deeply nested files stall the run or hide part of the project | 1 MB per file, 20,000 files and 40 levels deep. Skipped files are listed and the answer is marked partial | `hostile: binary, oversized and deeply nested` |
| BC-6 | Input made to make the regexes slow | Repeats in the patterns are bounded; a test feeds unclosed braces, comments and template strings | `hostile: inputs built to make regexes slow` |
| BC-7 | Terminal escape codes in file names or text rewrite the terminal or the clipboard | Every printed name and note goes through `shown()`, which turns control, bidi and zero-width characters into `?` | `hostile: terminal escape codes` |
| BC-8 | A key value printed in the output, logs or SARIF | Only the kind of key and the place are reported | `a fake key in a comment ... by kind only` |
| BC-10 | The checked repository's git settings start a program (`core.fsmonitor`, hooks, a pager), or a planted `git` is run | git runs once, only to list ignored files: no shell, a 20 s timeout, and fsmonitor, hooks and pager turned off on the command line, which wins over the repository's settings. git is taken only from absolute `PATH` folders outside the checked folder. If anything fails, every file is read as if there were no git | `test/git-ignored.test.mjs` (a planted fsmonitor program that does run under plain git, and a planted git) |
| BC-11 | An ignore rule hides an open route | Only files that are ignored and not committed are skipped, and the number is printed | `files git ignores are skipped and counted; committed and new files are read` |
| BC-12 | An open route taken for a harmless one: the caller's own key, a shared secret, a request that isn't billed, an old copy | Own key: only when the key comes from the request with no fallback to the server's. Secret: only when it isn't a public variable and the check can't be skipped. Not billed: only addresses on a short known list. Old copies: listed by name, and a live route folder is never skipped for its name | `F6`, `F9`, `F15` and `F16` tests, each with an open route of the same shape |
| BC-13 | A paid call nobody can see the way into is dropped without a word | It's listed under "no route found", in text and JSON. Browser-side files are the exception (see README, "What it can't see") | `a paid call with no route is listed` |
| BC-14 | A project so large or tangled that the search for ways in stops early and hides an open route | The search is bounded, and when it stops at a bound the call is reported as "not sure", never dropped or given a "yes" | `bounds: more callers, mounts, steps or assignments than are read` |
| BC-9 | Output that changes between runs, so CI diffs are noise | Sorted by code point, relative POSIX paths, no times | `same project, same bytes` |

## Open

- `npm test` checks the Supabase store through a fake PostgREST that copies the SQL's results. The SQL itself was run on
  a real Postgres 17 with 40 connections at once on 22 Dec 2026 (`scripts/real-postgres.mjs`): with room for 5 calls,
  exactly 5 got through in each of 25 rounds. It hasn't run inside a Supabase project yet, and `meterlock_cleanup()`
  was only checked for who may run it.
- The Lua scripts in `stores/upstash.mjs` are tested only through a fake server that matches the script text and
  copies its results. They haven't run in a real Redis yet.
- `npm test` checks the Durable Object store with an in-memory namespace. It also ran in `workerd`, Cloudflare's own
  runtime, on 22 Dec 2026 (`scripts/real-workerd.mjs`): with 40 requests at once and room for 5, exactly 5 got through
  in each of 25 rounds. The hourly cleanup alarm wasn't run there, and nothing was deployed to Cloudflare.
- The client-IP headers were checked against each platform's docs on 22 Dec 2026. Netlify's is from its support forum.
  Supabase documents none. Recheck them before each release.
