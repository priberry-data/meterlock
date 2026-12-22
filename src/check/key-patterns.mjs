// Key and name patterns for AI and other metered APIs.
//
// Taken from greenlitlab 0.6.3, src/scan-files.mjs (Apache-2.0, Priberry), which launch-blockers 0.3.0 also uses
// (its src/scan-files.mjs re-exports greenlitlab's). Only the parts about paid APIs are kept here: KEY_SHAPES is cut
// to the AI and metered-message providers, PAID to the same list, and the Google AIza shape comes from greenlitlab's
// Gemini check. Changes from the original are marked "meterlock:". Keep these in step when greenlitlab's change.

export const PUBLIC_PREFIX = "(?:VITE_|NEXT_PUBLIC_|REACT_APP_|EXPO_PUBLIC_|PUBLIC_|NUXT_PUBLIC_|GATSBY_|STORYBOOK_)";

// meterlock: the AI and per-message services from greenlitlab's PAID list (payments, chat and storage taken out).
export const PAID = "OPENAI|ANTHROPIC|CLAUDE|GEMINI|GOOGLE_AI|GOOGLE_GENAI|GROQ|OPENROUTER|MISTRAL|PERPLEXITY|REPLICATE|HUGGINGFACE|HF|DEEPSEEK|XAI|GROK|COHERE|TOGETHER|FIREWORKS|ELEVENLABS|DEEPGRAM|ASSEMBLYAI|VOYAGE|FAL|RUNWAY|STABILITY|TAVILY|SERPAPI|FIRECRAWL|EXA|RESEND|SENDGRID|MAILGUN|POSTMARK|BREVO|TWILIO";

// A paid key behind a public prefix (VITE_OPENAI_API_KEY): it is built into the page every visitor downloads.
export const PAID_KEY_NAME = new RegExp(`\\b(${PUBLIC_PREFIX}(?![A-Z0-9_]*(?:PUBLISHABLE|_PK(?:_|$)|PUBLIC_KEY|ANON|CLIENT_ID|SITE_KEY|APP_ID|PROJECT_ID|ACCOUNT_ID|MEASUREMENT|STOREFRONT))[A-Z0-9_]*?(?:${PAID})[A-Z0-9_]*?(?:KEY|TOKEN))(?![A-Z0-9_])`, "g");

// Keys recognised by their shape. Only the kind and the place are ever reported, never the value.
export const KEY_SHAPES = [
  ["an OpenAI key", /\bsk-(?:proj|svcacct|admin)-[A-Za-z0-9_-]{16,}|\bsk-[A-Za-z0-9]{40,}\b/g],
  ["an Anthropic key", /\bsk-ant-(?:api|admin)\d{2}-[A-Za-z0-9_-]{20,}/g],
  ["an OpenRouter key", /\bsk-or-v1-[a-f0-9]{32,}/g],
  ["a Groq key", /\bgsk_[A-Za-z0-9]{40,}/g],
  ["an xAI key", /\bxai-[A-Za-z0-9]{40,}/g],
  ["a Replicate token", /\br8_[A-Za-z0-9]{30,}/g],
  ["a Hugging Face token", /\bhf_[A-Za-z0-9]{30,}/g],
  ["a SendGrid key", /\bSG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}/g],
  ["a Resend key", /\bre_[A-Za-z0-9]{8,}_[A-Za-z0-9]{16,}/g],
  // meterlock: from greenlitlab's Gemini check. A Google key can call Gemini once that API is on in its project.
  ["a Google API key", /\bAIza[0-9A-Za-z_-]{35}\b/g],
];

export const PLACEHOLDER = /x{4,}|\.\.\.|your[_-]|example|placeholder|dummy|<|\*{3,}|changeme|replace/i;

// A name written in a comment ships nothing.
export function inComment(text, index) {
  const start = text.lastIndexOf("\n", index - 1) + 1;
  const before = text.slice(start, index);
  return /^\s*(\*|\/\*|\/\/|#|--|<!--)/.test(before) || /(^|[^:"'`])\/\/[^"'`]*$/.test(before);
}

// meterlock: greenlitlab's dangerouslyAllowBrowser rule, as one test. Bring-your-own-key apps (the visitor types their
// own key) aren't flagged: only a key from the build env or written into the code.
export function aiSdkInBrowser(code) {
  return /[{,]\s*dangerouslyAllowBrowser\s*:\s*true/.test(code) && (/\b(import\.meta\.env|process\.env|Deno\.env)\b/.test(code) || /\bapiKey\s*:\s*["'`]((sk-|sk_|gsk_|xai-|pplx-|AIza)[A-Za-z0-9_-]{16,}|[A-Za-z0-9]{32,})["'`]/.test(code));
}
