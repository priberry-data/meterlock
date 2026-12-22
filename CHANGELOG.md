# Changelog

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
