import Anthropic from "@anthropic-ai/sdk";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth-options";

const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });

export async function POST(req: Request) {
  const session = await getServerSession(authOptions);
  if (!session?.user) {
    return Response.json({ error: "Sign in first" }, { status: 401 });
  }

  const { messages } = await req.json();
  if (JSON.stringify(messages).length > 20000) return Response.json({ error: "Too long" }, { status: 413 });

  const reply = await anthropic.messages.create({
    model: "claude-haiku-4-5",
    max_tokens: 1024,
    system: "You are a helpful study assistant for this app's lessons.",
    messages,
  });
  return Response.json(reply);
}
