# Meterlock

Find the places where strangers can run up your AI bill, and a small limiter to stop them.

## The problem

Apps built with Lovable, Bolt, v0, Replit, Cursor or Claude Code often have a server route that calls a paid AI API
(OpenAI, Anthropic, Gemini, OpenRouter and others) for whoever asks. There's often no sign-in, no per-user limit and
no spending cap. Sometimes the caller even picks the model and writes the whole prompt, which turns the route into a
free proxy to your key.

Bots find these routes, and so do people looking for free AI. Your credits go overnight.

Meterlock has two parts:

1. **`meterlock check`** reads your code and finds every such route.
2. **The middleware** is one small file with no dependencies. You put it in front of the paid call.

## The check

```sh
npx github:priberry-data/meterlock#v0.1.4 check path/to/your-app
```

This runs it straight from this repository and needs Git. From a copy of the repository, use `node bin/meterlock.mjs check path/to/your-app`.

It reads the code. It never runs your code and never calls any API. It finds server code that calls a paid API:

- Supabase edge functions
- Next.js route handlers, API routes and server actions
- Vercel, Netlify and Cloudflare functions and Workers
- TanStack Start server functions and server routes
- Remix 2 and React Router 7 actions and loaders, SvelteKit server routes and form actions, Nuxt server routes
- Express, Hono, Fastify, NestJS and other Node servers

It starts at the paid call and works back through your own files to the routes that lead to it (up to twelve functions; past that it says "not sure").
So a route that calls a service that calls `lib/ai.ts` counts, and a sign-in check in the route counts for the call in
the helper. Express middleware set up in the main file counts for the routers mounted after it.

In a git repository, files that git ignores are skipped, and stderr says how many code files that was. A committed file
is always read, even when an ignore rule matches it. If git isn't available, every file is read.
A `.env` file that git ignores is never opened.

For each call it answers yes, no or **not sure**:

| Question | What "yes" means |
| --- | --- |
| sign-in | A known sign-in check runs before the call, and a failed check stops the request |
| per-user/IP limit | A request limit runs before the call |
| token cap | `max_tokens` (or the provider's name for it) is fixed by your server, not by the caller |
| caller picks model/prompt | The caller chooses the model, sends the whole request body, or writes the whole prompt with no instructions from your server. Here "yes" is the bad answer |
| spending cap | A budget or credits check runs before the call |
| bot check | Turnstile, reCAPTCHA, hCaptcha, Vercel BotID or Arcjet on a route anyone can call |

It also reports paid API keys in browser code. These are keys written into the code, keys named `VITE_OPENAI_API_KEY`
and the like, and AI SDKs set to `dangerouslyAllowBrowser`. The key patterns come from greenlitlab and Launch Blockers
(see `src/check/key-patterns.mjs`). Only the kind of key and where it is are reported, never the value.

**"Not sure"** means a check may be there but this tool can't prove it. The deciding code could be an imported helper
(`requireUser()` from another package), a wrapper (`withAuth(handler)`), Next.js `middleware.ts` or `proxy.ts`, or
Express middleware defined in another file. It also covers a hand-written request limit, and a check that only runs
some of the time (`if (secret && header !== secret)`). Such a route is never reported as clear. A route is listed as having every check in place
only when every answer is a plain yes that the check found itself.

Findings are ranked:

| Level | Example |
| --- | --- |
| critical | An open proxy to your OpenAI key with no limit. Anyone can call your key with no limit. A paid key in browser code |
| high | Anyone can call it and there's a request limit but no spending cap. Any signed-in user can use it for anything, with no limit |
| medium | Signed-in users can call it with no limit. No fixed cap on output tokens |
| low | A request limit or a spending cap, not both. No bot check on a public route. An admin-only route with no limit. A route that spends the caller's own key. A request to the provider that isn't billed, such as listing models |

Two lists come after the findings. They never change the exit code, not even with `--strict`, so read them:

- **Old copies, not checked.** Paid calls in folders and files named like `archive/`, `backup/` or `route.old.ts`. A live
  route that happens to be called `archive` is still checked.
- **Paid API calls with no route found that leads to them.** Often a script or a job. If a page or an app can reach one,
  check it by hand.

Each finding comes with a fix prompt to paste into your coding agent. Here is the output for the Lovable-style fixture:

```text
Meterlock 0.1.4: 1 paid API call found in 3 files (fixtures/lovable-edge)

CRITICAL  An OpenAI key is written into code that ships to the browser
          src/lib/assistant.ts:5

CRITICAL  A paid API key is named so it ships to the browser (the variable VITE_OPENAI_API_KEY)
          src/lib/assistant.ts:5

CRITICAL  An open proxy to your OpenAI key with no limit
          supabase/functions/chat/index.ts:17  (Supabase edge function)
          sign-in: NO   per-user/IP limit: NO   token cap: NO   caller picks model/prompt: yes   spending cap: NO   bot check: NO
          - verify_jwt is off for chat, so not even the public anon key is needed.
          - The caller picks the model.
          - The caller writes the whole prompt, with no instructions fixed by your server.
          - No size limit on the input was seen.
          Fix: paste this into your coding agent:
            supabase/functions/chat/index.ts:17 calls OpenAI for anyone who asks, lets them choose what to send, ...
```

Options:

| Option | What it does |
| --- | --- |
| `--json` | Prints JSON |
| `--sarif` | Prints SARIF 2.1.0, for GitHub code scanning |
| `--fail-on <level>` | Exits with 1 when there's a finding at this level or worse. The default is `high`; `never` turns it off |
| `--strict` | Counts "not sure" findings toward `--fail-on` |
| `--no-prompts` | Leaves the fix prompts out of the terminal output |

Exit codes: 0 means nothing at or above `--fail-on`; 1 means something is; 2 means bad usage or a folder it can't read or that has no code.

Output is the same on every run and every system. Findings are sorted and paths are relative with forward slashes.
There are no timestamps.

## The middleware

`src/middleware/index.mjs` plus the one store you use. It has no dependencies and no Node-only imports. It's not on
npm yet, so copy `src/middleware/` into your app (for example `supabase/functions/_shared/meterlock/` or
`lib/meterlock/`) and import from there.

On each request it checks these, in order:

1. The clock
2. Who is calling
3. The body size
4. The model, from your allow-list
5. `max_tokens`, lowered to your cap (or set, if the caller left it out). `n` is held at 1
6. Your bot check
7. The per-IP limit
8. The per-user limit
9. The daily budget per user and in total

The budget is **reserved before the call** for the worst case (the whole input plus the full output cap). It is
**settled after the call** to the real usage. If the store holding the counters can't be reached, it answers no
(fail closed), and the caller gets a 503 with a clear message.

```js
const guard = createGuard({
  store,                       // see "Stores" below
  platform: "vercel",          // whose client-IP header to trust: see "Client IP" below
  models: ["gpt-4o-mini"],     // the first is the default
  maxTokens: 1024,
  maxBodyBytes: 32_768,
  perUser: { requests: 20, windowSeconds: 60 },
  perIp: { requests: 30, windowSeconds: 60 },
  budget: { perUserDaily: 100_000, totalDaily: 2_000_000 }, // tokens, or micro-dollars with `prices`
  // prices: { "gpt-4o-mini": [0.15, 0.6] },               // US dollars per million input and output tokens
  // botCheck: turnstileCheck({ secret: env.TURNSTILE_SECRET }),
});

const gate = await guard.begin(request, { userId });  // after your own sign-in check
if (!gate.ok) return gate.response();                // 401, 400, 403, 413, 429 or 503, as JSON
// ...call the provider with gate.body (model and max_tokens already checked)...
await gate.settle({ inputTokens, outputTokens });     // from the provider's usage
```

The middleware doesn't sign anyone in. Check the user with your own auth first, then pass their id. With no user id
it refuses (401), unless you set `requireUser: false`.

### Supabase edge function (Deno)

Run `migrations/meterlock.sql` once. It creates the counters table with Row Level Security on and no policies, and two
functions that anon and signed-in users can't run.

```ts
import { createClient } from "jsr:@supabase/supabase-js@2";
import { createGuard, supabaseStore } from "../_shared/meterlock/index.mjs";

const guard = createGuard({
  store: supabaseStore({ url: Deno.env.get("SUPABASE_URL")!, serviceKey: JSON.parse(Deno.env.get("SUPABASE_SECRET_KEYS")!)["default"] }),
  platform: "supabase",
  models: ["gpt-4o-mini"],
  budget: { perUserDaily: 50_000, totalDaily: 1_000_000 },
});

Deno.serve(async (req) => {
  const supabase = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_ANON_KEY")!);
  const token = (req.headers.get("Authorization") ?? "").replace("Bearer ", "");
  const { data, error } = await supabase.auth.getUser(token);
  if (error || !data.user) return new Response("Sign in first", { status: 401 });

  const gate = await guard.begin(req, { userId: data.user.id });
  if (!gate.ok) return gate.response();
  const r = await fetch("https://api.openai.com/v1/chat/completions", {
    method: "POST",
    headers: { Authorization: `Bearer ${Deno.env.get("OPENAI_API_KEY")}`, "Content-Type": "application/json" },
    body: JSON.stringify({ model: gate.body.model, max_tokens: gate.body.max_tokens, messages: [{ role: "system", content: "You help with this app's recipes." }, ...gate.body.messages] }),
  });
  const j = await r.json();
  await gate.settle({ inputTokens: j.usage?.prompt_tokens, outputTokens: j.usage?.completion_tokens });
  return Response.json(j);
});
```

### Cloudflare Worker

Use the Durable Object store: one object handles one request at a time, so the check and the add can't interleave.

```js
import { createGuard, durableObjectStore, MeterlockCounter } from "./meterlock/index.mjs";
export { MeterlockCounter }; // and add the binding and migration shown in stores/durable-object.mjs

export default {
  async fetch(request, env) {
    const guard = createGuard({ store: durableObjectStore(env.METERLOCK), platform: "cloudflare", models: ["@cf/meta/llama-3.1-8b-instruct"], budget: { perUserDaily: 50_000, totalDaily: 1_000_000 } });
    const userId = await yourSignInCheck(request, env); // returns null when not signed in
    const gate = await guard.begin(request, { userId });
    if (!gate.ok) return gate.response();
    // ...call the model with gate.body, then gate.settle(usage)...
  },
};
```

`kvStore(env.KV)` also exists, but KV can't add atomically. Under parallel load it lets more through than the limits
say, so `createGuard` refuses it unless you set `acceptRaces: true`.

### Vercel or Next.js route handler

```ts
import { createGuard, upstashStore } from "@/lib/meterlock/index.mjs";
import { auth } from "@/auth";

const guard = createGuard({
  store: upstashStore({ url: process.env.UPSTASH_REDIS_REST_URL!, token: process.env.UPSTASH_REDIS_REST_TOKEN! }),
  platform: "vercel", // use "node" if you host Next.js yourself
  models: ["claude-haiku-4-5"],
  budget: { perUserDaily: 50_000, totalDaily: 1_000_000 },
});

export async function POST(req: Request) {
  const session = await auth();
  if (!session?.user?.id) return Response.json({ error: "Sign in first" }, { status: 401 });
  const gate = await guard.begin(req, { userId: session.user.id });
  if (!gate.ok) return gate.response();
  // ...call the provider with gate.body.model, gate.body.max_tokens and gate.body.messages, then gate.settle(usage)...
}
```

In a server action, there is no `Request`. Pass the body yourself:
`guard.begin({ headers: await headers() }, { userId, body: { model, messages } })`.

### Netlify function

The same as Vercel, with `platform: "netlify"`.

### Node or Express

```js
import express from "express";
import { createGuard, upstashStore } from "./meterlock/index.mjs";

const guard = createGuard({
  store: upstashStore({ url: process.env.UPSTASH_REDIS_REST_URL, token: process.env.UPSTASH_REDIS_REST_TOKEN }),
  platform: "node",
  trustProxyHops: 1, // how many proxies you run in front of the app; 0 when there are none
  models: ["gpt-4o-mini"],
  budget: { perUserDaily: 50_000, totalDaily: 1_000_000 },
});

app.post("/api/chat", requireSignIn, express.json({ limit: "32kb" }), guard.express({ getUser: (req) => req.user?.id }), async (req, res) => {
  const gate = req.meterlock;
  // ...call the provider with gate.body, then await gate.settle(usage)...
});
```

`memoryStore()` is for tests and single-process servers only. Each serverless instance has its own memory, so on
Vercel, Netlify, Supabase or Workers it limits nothing across instances.

### Stores

| Store | Where | Atomic |
| --- | --- | --- |
| `memoryStore()` | Tests, one long-running process | Yes |
| `supabaseStore({ url, serviceKey })` | Supabase; needs `migrations/meterlock.sql` | Yes: one SQL statement checks and adds |
| `upstashStore({ url, token })` | Upstash or any Redis REST server like it | Yes: one Lua script checks and adds |
| `durableObjectStore(env.BINDING)` | Cloudflare Workers | Yes: one object, one request at a time |
| `kvStore(env.KV)` | Cloudflare Workers | **No**: refused unless `acceptRaces: true` |

A store is two functions: `reserve(key, amount, limit, ttlSeconds)` adds `amount` only if the total stays at or under
`limit`. `adjust(key, delta, ttlSeconds)` adds with no limit. Write your own if you like. Mark it `atomic: true` only
if the check and the add can't interleave.

### Client IP

The per-IP limit trusts only the header the platform sets itself:

| Platform | Header read | Why |
| --- | --- | --- |
| `cloudflare` | `CF-Connecting-IP` | Cloudflare replaces any copy the client sends |
| `vercel` | `x-vercel-forwarded-for` | Set by Vercel's edge. Vercel overwrites `x-forwarded-for` too, but a proxy in front of Vercel can change that one |
| `netlify` | `x-nf-client-connection-ip` | The client-IP header Netlify says it keeps stable |
| `node` | The socket address, or with `trustProxyHops: n`, the entry n places from the right of `X-Forwarded-For` | The left entries are whatever the client wrote |
| `supabase`, `other` | None | Supabase documents no client-IP header for edge functions. Anonymous callers share one bucket; signed-in callers get the per-user limit only |

The platform is never guessed from the headers. On a plain Node server, anyone can send `CF-Connecting-IP`.
IPv6 addresses are counted per /64, since one home or server gets a whole /64.

### Service keys

`serviceKeys: [env.CRON_KEY]` lets your own jobs call the route with the `x-meterlock-service-key` header, in place of
a user id. Keys must be at least 16 characters and are compared in constant time. Service callers still count toward
the total budget.

## What it can't see

- **Code it didn't read.** Imported packages, generated code, other repos and import aliases other than `@/`, `~/`, `~~/` and `$lib`.
  Where that code could decide the answer, it says "not sure". When it's the way in that can't be followed, the call is
  in the "no route found" list.
- **Frameworks it doesn't follow.** tRPC procedures, Firebase functions, Remix 3 controllers, and routes set up in a config file rather than by file name.
  A paid call in one of these isn't ranked. It's in the "no route found" list.
- **Pages the server renders.** A paid call made while a page is built (a Next.js server component, for example) runs for
  every visitor. It's in the "no route found" list, not ranked.
- **Functions picked from a table at run time.** For example `PROVIDERS[name].generate()`. The paid call is in the
  "no route found" list, not ranked.
- **Functions only your own queue or timer calls.** A queue worker at a public address, or a helper only a Worker's
  timer uses, looks like any other open route, so it's reported as one. If the platform really keeps strangers out, ignore the finding.
- **A repository of templates.** Many separate sample apps in one folder are read as one project. Check one at a time.
- **Two main files.** When one server file puts a limit in front of a router and another doesn't, it can't tell which
  one you deploy, so it says "not sure".
- **Files your app never loads.** It works this out only for a plain Vite app whose imports it can all follow. There, a
  key in an unused file is "not sure". Anywhere else it's reported as if it ships.
- **Keys put in the page by your build settings.** For example Vite's `define` with a name that doesn't say it's public.
- **Spending limits outside the code.** For example a monthly limit in the provider's dashboard, an API gateway, a WAF
  rule or Cloudflare rate limiting rules. Set a dashboard limit anyway: it's the last line.
- **Whether a check is right.** It sees that a sign-in check or a limit exists and runs first. It doesn't test that the
  check works, that the limit is low enough, or that your budget fits your wallet.
- **Calls from places it doesn't know.** Python, Go and Ruby servers, a provider it doesn't list, or a URL built at run
  time. The list is in `src/check/calls.mjs`.
- **Whether a check is wired up right in every case.** A sign-in check counts when an `if` tests what it returned and
  then returns or throws. Unusual shapes can be missed either way.
- **Data flow beyond simple cases.** "Caller picks model/prompt" follows values from the request into the call. Across
  files it says "not sure" at most, and a value kept in an object or a database on the way can be missed.
- **Very large generated files.** Only the first 300 paid calls in one file are checked. The result is then marked partial.

The middleware can't stop:

- a caller who signs up for many accounts (keep sign-up behind a bot check or email check, and keep `totalDaily` low)
- spend on routes you didn't put it in front of
- spend from a key that has already leaked (revoke that key)

Read `THREAT-MODEL.md` for the full list.

## Tests

```sh
node scripts/test.mjs
```

TypeScript types come with the middleware (`index.d.mts`, beside `index.mjs`).

These tests use a throwaway HOME and local fake servers for Upstash, Supabase, Turnstile and an AI provider. No test
calls a real API. `scripts/real-postgres.mjs` runs the SQL on a real Postgres, if you
have one, and `scripts/real-workerd.mjs` runs the limiter in Cloudflare's own runtime.

Apache-2.0. Key patterns are adapted from greenlitlab (Apache-2.0, Priberry).
