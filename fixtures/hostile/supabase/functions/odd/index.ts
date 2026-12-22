// An odd but harmless file. A FAKE key in a comment must not be reported: sk-proj-METERLOCKFAKE0000incomment00000
const banner = "\u001b[2J\u001b]52;c;Y2xpcGJvYXJk\u0007 escape codes in a string";
const nested = `template ${`inside ${"deeper"}`} still a string // not a comment`;
const re = /\/\*not a comment\*\//g;
Deno.serve(async (req) => {
  const body = await req.json();
  return fetch("https://api.anthropic.com/v1/messages", { method: "POST", body: JSON.stringify(body) });
});
/* this comment is never closed
const hidden = "sk-proj-METERLOCKFAKE0000hidden0000000";
