# Changelog

## 0.1.4

- **Fixed: a function protected by Supabase's own sign-in wrapper was called an open proxy, critical.** `withSupabase` and
  `createSupabaseContext` from `@supabase/server` now count as the check their settings ask for: `user` and `secret` close the door,
  `publishable` and `none` leave it open, and settings that aren't written out in place are "not sure".
- **A call only your own server can make is now low, and no longer called "any signed-in user".** That is a scheduled job, a webhook or another
  function that must send a secret.
- **The Supabase store works with the new keys.** `sb_secret_` keys go in the `apikey` header only, as Supabase asks. A publishable key is refused.

## 0.1.3

- **The fix prompt asks who calls the function first.** It always said to require a sign-in, which breaks a public chat, a webhook
  or a scheduled job. Each now gets the check that fits it.
- **A key in the browser:** make the new key and put it on the server, then revoke the old one the same day. Before, the prompt
  moved the leaked key to the server and spoke of replacing it last.

## 0.1.2 (25 December 2026)

Fewer findings that sound certain and turn out wrong. Each of these now says "not sure" instead:

- **A sign-in check one helper away.** A helper in the same file that calls your sign-in check, or answers 401 itself.
- **A limit in a helper that keeps its own count**, when the route acts on its answer.
- **A TanStack server function nothing in the project uses.** It may not be online.
- **An `examples/` or `docs/` folder beside the app.** A route called /docs or /examples is still checked like any other.

And a call paid with a key the caller sends is now recognised when the key is in the address, is one of two fields, or
comes through a schema in the same file. It is shown as low.

Checked by hand on 80 fresh TanStack Start apps, one finding each: 37 of 40 open server routes were right, and 31 of 40
server functions.

## 0.1.1 (23 December 2026)

- **Four more frameworks.** Open AI routes in TanStack Start, Remix 2 and React Router 7, SvelteKit and Nuxt are now found and
  ranked. Before, they were only listed as "no route found", or not mentioned at all in a `.tsx` file.
- **Two more ways to pay.** TanStack AI (`chat()` and the rest) and Cloudflare Workers AI (`env.AI.run()`).
- **A paid call in a page the server renders is listed.** Before, nothing was said about it.
- **`generateText()` is no longer taken for a request limit.** Its name contains "rate", so a certain finding could be
  shown as "not sure".
- A model checked against a `MODELS` list no longer counts as the caller's choice.

## 0.1.0 (23 December 2026)

The first public version: `meterlock check` finds server routes that call a paid AI API for anyone, and paid AI keys in
browser code. The middleware limits requests and daily spending in front of the call.
