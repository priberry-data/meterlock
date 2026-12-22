# Fixtures

Small fake apps for Meterlock's tests. Every key here is FAKE: it has the right prefix so the check can find it,
and the words METERLOCKFAKE in the middle so no provider would ever take it. No real names or projects.

| Folder | What it is | What Meterlock should say |
| --- | --- | --- |
| lovable-edge | A Lovable-style Supabase edge function calling OpenAI with no sign-in, plus a key in browser code | critical: open proxy, no limit; critical: key in browser |
| next-auth-no-limit | A Next.js route that checks sign-in but has no limit | medium: signed-in users, no limit |
| protected | A Next.js route with sign-in, Meterlock's limits and a budget | clear |
| v0-server-action | A v0-style server action that is an open proxy | critical: open proxy, no limit |
| hidden-auth | A route whose sign-in and limit checks are imported from a file that isn't there | not sure (never clear) |
| express-app | An Express app with a request limit but no spending cap | high: no spending cap |
| hostile | Odd but harmless input: unclosed comments, escape codes in strings, a fake key in a comment | no crash; no key reported from a comment |

The tests also build hostile folders on the fly (links out of the folder, link loops, binary and oversized files,
names with terminal escape codes), since those can't be committed on every system.
