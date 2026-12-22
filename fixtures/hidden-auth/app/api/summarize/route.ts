import OpenAI from "openai";
import { requireUser } from "@/lib/guards";
import { checkRateLimit, chargeCredits } from "@/lib/limits";

const openai = new OpenAI();

export async function POST(req: Request) {
  const user = await requireUser(req);
  await checkRateLimit(user.id);
  await chargeCredits(user.id, 1);

  const { text } = await req.json();
  const r = await openai.chat.completions.create({
    model: "gpt-4o-mini",
    max_tokens: 400,
    messages: [{ role: "system", content: "Summarise the text in three sentences." }, { role: "user", content: String(text).slice(0, 8000) }],
  });
  return Response.json({ summary: r.choices[0].message.content });
}
