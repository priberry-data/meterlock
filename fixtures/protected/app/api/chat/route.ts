import OpenAI from "openai";
import { createClient } from "@supabase/supabase-js";
import { createGuard, upstashStore } from "meterlock";

const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });
const supabase = createClient(process.env.SUPABASE_URL!, process.env.SUPABASE_ANON_KEY!);

const guard = createGuard({
  store: upstashStore({ url: process.env.UPSTASH_REDIS_REST_URL!, token: process.env.UPSTASH_REDIS_REST_TOKEN! }),
  platform: "vercel",
  models: ["gpt-4o-mini"],
  maxTokens: 800,
  perUser: { requests: 20, windowSeconds: 60 },
  perIp: { requests: 30, windowSeconds: 60 },
  budget: { perUserDaily: 50_000, totalDaily: 2_000_000 },
});

export async function POST(req: Request) {
  const token = req.headers.get("authorization")?.replace("Bearer ", "") ?? "";
  const { data, error } = await supabase.auth.getUser(token);
  if (error || !data.user) {
    return Response.json({ error: "Sign in first" }, { status: 401 });
  }

  const gate = await guard.begin(req, { userId: data.user.id });
  if (!gate.ok) return gate.response();

  const reply = await openai.chat.completions.create({
    model: gate.body.model,
    max_tokens: gate.body.max_tokens,
    messages: [{ role: "system", content: "Answer questions about the user's saved notes." }, ...gate.body.messages],
  });
  await gate.settle({ inputTokens: reply.usage?.prompt_tokens, outputTokens: reply.usage?.completion_tokens });
  return Response.json(reply);
}
