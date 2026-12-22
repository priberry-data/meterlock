// Types for the Meterlock middleware. test/package.test.mjs checks that they name everything index.mjs exports.

export type Platform = "cloudflare" | "vercel" | "netlify" | "node" | "supabase" | "other";

/** Where the counters live. `atomic: true` only if the check and the add can't interleave. */
export interface Store {
  atomic: boolean;
  /** Add `amount` only if the total stays at or under `limit`. */
  reserve(key: string, amount: number, limit: number, ttlSeconds: number): Promise<{ ok: boolean; used: number }>;
  /** Add `delta` with no limit, never below zero. */
  adjust(key: string, delta: number, ttlSeconds: number): Promise<void>;
}

export interface RateLimit {
  requests: number;
  windowSeconds: number;
}

export interface Context {
  /** The signed-in user's id, from your own sign-in check. */
  userId?: string | number | null;
  /** The body, when it has been read already or there is no Request. */
  body?: unknown;
  /** The model, when it is in the address instead of the body. */
  model?: string;
  /** The socket's address. Read on platform "node" only. */
  ip?: string;
}

/** A Request, or anything with headers (pass the body in the context). */
export type RequestLike = Request | { headers: Headers | Record<string, string | string[] | undefined> };

export interface GuardOptions {
  store: Store;
  platform: Platform;
  /** The models callers may use. The first is the default. */
  models: string[];
  /** In tokens a day, or in micro-dollars when `prices` is set. */
  budget: { perUserDaily: number; totalDaily: number };
  /** US dollars per million input and output tokens, for every model. */
  prices?: Record<string, [input: number, output: number]>;
  /** Most output tokens per call. Default 1024. */
  maxTokens?: number;
  /** Where to put the cap when the caller sent none. Default "max_tokens". */
  tokenField?: "max_tokens" | "max_completion_tokens" | "max_output_tokens" | "generationConfig.maxOutputTokens";
  /** Default 32768. */
  maxBodyBytes?: number;
  /** Default 20 a minute. */
  perUser?: RateLimit | false;
  /** Default 30 a minute. */
  perIp?: RateLimit | false;
  /** Default true: no user id, no call. */
  requireUser?: boolean;
  /** Anything but `true` refuses the call. */
  botCheck?: (request: any, ctx: Context & { body: Record<string, any> }) => boolean | Promise<boolean>;
  /** For your own jobs (header x-meterlock-service-key). At least 16 characters each. */
  serviceKeys?: string[];
  /** Platform "node" only: how many proxies you run in front of the app. Default 0. */
  trustProxyHops?: number;
  /** Default 2000. */
  storeTimeoutMs?: number;
  /** Must be true to use a store that can't add atomically. */
  acceptRaces?: boolean;
  now?: () => number;
}

export interface Usage {
  inputTokens?: number;
  outputTokens?: number;
}

export interface OpenGate {
  ok: true;
  /** The caller's JSON body, with the model and the token cap already checked. */
  body: Record<string, any>;
  model: string;
  who: string;
  reserved: number;
  /** Settle to the real usage. Without both numbers, the reservation stays spent. */
  settle(usage?: Usage): Promise<{ ok: true; delta: number } | { ok: false; reason: string }>;
}

export interface ClosedGate {
  ok: false;
  status: number;
  error: string;
  message: string;
  retryAfter?: number;
  cause?: unknown;
  response(): Response;
}

export type Gate = OpenGate | ClosedGate;

export interface Guard {
  begin(request: RequestLike, ctx?: Context): Promise<Gate>;
  /** Express or Connect. The handler reads `req.meterlock`. */
  express(options?: { getUser?: (req: any) => string | number | null | undefined | Promise<string | number | null | undefined> }): (req: any, res: any, next: (error?: any) => void) => Promise<void>;
}

export function createGuard(options: GuardOptions): Guard;

export class MeterlockConfigError extends Error {}

export const IP_HEADERS: Readonly<{ cloudflare: string; vercel: string; netlify: string }>;
export function clientIp(platform: Platform, headers: Headers, ctx?: Context, trustProxyHops?: number): string | null;
export function normaliseIp(value: unknown): string | null;
export function safeEqual(a: string, b: string): Promise<boolean>;
export function turnstileCheck(options: { secret: string; url?: string; fetchFn?: typeof fetch }): (request: any, ctx: any) => Promise<boolean>;

export function memoryStore(options?: { now?: () => number }): Store & { peek(key: string): number };
export function supabaseStore(options: { url: string; serviceKey: string; fetchFn?: typeof fetch }): Store;
export function upstashStore(options: { url: string; token: string; prefix?: string; fetchFn?: typeof fetch }): Store;
/** Not atomic: createGuard refuses it unless `acceptRaces` is true. */
export function kvStore(namespace: { get(key: string): Promise<string | null>; put(key: string, value: string, options?: any): Promise<void> }, options?: { prefix?: string }): Store;
export function durableObjectStore(namespace: { idFromName(name: string): any; get(id: any): any }, options?: { name?: string }): Store;
/** The Durable Object that holds the counters. Export it from your Worker. */
export class MeterlockCounter {
  constructor(state: any, env?: any);
  fetch(request: Request): Promise<Response>;
  alarm(): Promise<void>;
}
