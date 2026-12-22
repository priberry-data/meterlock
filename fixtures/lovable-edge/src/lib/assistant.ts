import OpenAI from "openai";

// FAKE key for Meterlock's tests: it has OpenAI's prefix but would never be accepted.
const client = new OpenAI({
  apiKey: import.meta.env.VITE_OPENAI_API_KEY ?? "sk-proj-METERLOCKFAKE0000notarealkey0000",
  dangerouslyAllowBrowser: true,
});

export async function quickReply(text: string) {
  const r = await client.chat.completions.create({ model: "gpt-4o-mini", messages: [{ role: "user", content: text }] });
  return r.choices[0].message.content;
}
