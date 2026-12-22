"use server";

import { generateText } from "ai";
import { openai } from "@ai-sdk/openai";

export async function generate(prompt: string, model: string = "gpt-4o") {
  const { text } = await generateText({
    model: openai(model),
    prompt,
  });
  return text;
}
