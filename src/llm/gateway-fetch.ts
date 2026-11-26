import { isBudgetError } from './budget';

/** One model's price in USD per token, as the server sends it in `gateway.prices`. */
export interface GatewayPrice { input: number; output: number; cache_read: number | null; cache_write: number | null }

/**
 * The price of the route that served a call (`provider/model`), else the
 * run's model's price; `matched` is false when it had to fall back.
 */
export function priceOf(prices: Readonly<Record<string, GatewayPrice>>, model: string, route?: string): { price: GatewayPrice; matched: boolean } {
  const own = route ? prices[route] : undefined;
  return own ? { price: own, matched: true } : { price: prices[model], matched: !route };
}

/** What Bifrost says about one model response in its headers. */
export interface GatewayResponse {
  request_id?: string;
  /** The provider that served the call (`x-bifrost-routing-info-provider`). */
  provider?: string;
  /** The model that served the call (`x-bifrost-resolved-model`), without the provider. */
  model?: string;
  /** The provider and model the call asked for. */
  requested_provider?: string;
  requested_model?: string;
  /** True when a fallback served the call instead of the requested model. */
  fallback: boolean;
  /** `x-bifrost-error-type` on a refusal, such as `policy_budget_exceeded`. */
  error_type?: string;
}

type HeaderSource = { get(name: string): string | null };

/** A response's token usage; prompt_tokens includes cache reads and writes. */
export interface PromptUsage { prompt_tokens: number; completion_tokens: number; cache_read_tokens: number; cache_write_tokens: number }

/**
 * Reads cache reads and writes from an OpenAI-shaped usage object in the
 * spellings the upstreams use: `prompt_tokens_details.cached_tokens` and
 * `cache_write_tokens` / `cache_creation_tokens`, or Anthropic's
 * `cache_read_input_tokens` / `cache_creation_input_tokens`.
 */
export function readUsage(usage: unknown): PromptUsage | undefined {
  if (!usage || typeof usage !== 'object') return undefined;
  const u = usage as Record<string, any>;
  const d = (u.prompt_tokens_details ?? {}) as Record<string, any>;
  const n = (...values: unknown[]) => { for (const v of values) if (typeof v === 'number' && Number.isFinite(v)) return v; return 0; };
  return {
    prompt_tokens: n(u.prompt_tokens),
    completion_tokens: n(u.completion_tokens),
    cache_read_tokens: n(d.cached_tokens, u.cache_read_input_tokens),
    cache_write_tokens: n(d.cache_write_tokens, d.cache_creation_tokens, u.cache_creation_input_tokens),
  };
}

/**
 * A call's cost from its tokens and its route's price. Bifrost returns no cost.
 * Cache reads and writes use their own price, else the input price.
 */
export function costOf(u: { input_tokens: number; output_tokens: number; cache_read_tokens: number; cache_write_tokens: number }, price: GatewayPrice): number {
  const cost = u.input_tokens * price.input + u.output_tokens * price.output +
    u.cache_read_tokens * (price.cache_read ?? price.input) + u.cache_write_tokens * (price.cache_write ?? price.input);
  // Drops float noise from per-token prices.
  return Math.round(cost * 1e12) / 1e12;
}

/**
 * Passes a streamed (SSE) body through unchanged and reads each `usage`
 * object as its line goes by. Bifrost puts it on the `finish_reason` chunk,
 * where Strands does not look, so the run's token counts come from here.
 */
function watchUsage(response: Response, onUsage: (usage: PromptUsage) => void): Response {
  if (!response.body || !(response.headers.get('content-type') ?? '').includes('text/event-stream')) return response;
  const decoder = new TextDecoder();
  let buffer = '';
  const scan = (line: string) => {
    if (!line.startsWith('data: {') || !line.includes('"usage"')) return;
    try { const usage = readUsage(JSON.parse(line.slice(6)).usage); if (usage) onUsage(usage); } catch { /* not JSON: leave it to the client */ }
  };
  const body = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      buffer += decoder.decode(chunk, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      for (const line of lines) scan(line.trim());
      controller.enqueue(chunk);
    },
    flush() { scan(buffer.trim()); },
  }));
  return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
}

function num(value: string | null): number | undefined {
  if (value === null || value.trim() === '') return undefined;
  const n = Number(value);
  return Number.isFinite(n) ? n : undefined;
}

const text = (headers: HeaderSource, name: string) => headers.get(name)?.trim().slice(0, 256) || undefined;

/** Reads Bifrost's routing headers (`client.extra_fields_placement: "headers"`). */
export function readGatewayHeaders(headers: HeaderSource): GatewayResponse {
  const provider = text(headers, 'x-bifrost-routing-info-provider') ?? text(headers, 'x-bifrost-provider');
  const model = text(headers, 'x-bifrost-resolved-model') ?? text(headers, 'x-bifrost-routing-info-model');
  const requestedProvider = text(headers, 'x-bifrost-routing-info-requested-provider');
  const requestedModel = text(headers, 'x-bifrost-routing-info-requested-model') ?? text(headers, 'x-bifrost-original-model');
  const flagged = headers.get('x-bifrost-routing-info-is-fallback') === 'true' || (num(headers.get('x-bifrost-fallback-index')) ?? 0) > 0;
  const differs = !!model && !!requestedModel && (model !== requestedModel || (!!provider && !!requestedProvider && provider !== requestedProvider));
  return {
    request_id: text(headers, 'x-bifrost-request-id'),
    provider, model, requested_provider: requestedProvider, requested_model: requestedModel,
    fallback: flagged || differs,
    error_type: text(headers, 'x-bifrost-error-type'),
  };
}

const UNIT_MS: Record<string, number> = { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000, w: 604_800_000 };

/** A Bifrost reset duration ("1m", "1h30m", "1d") in ms; undefined when unreadable. */
export function durationMs(value: string): number | undefined {
  const parts = [...value.matchAll(/(\d+(?:\.\d+)?)(ms|s|m|h|d|w)/g)];
  if (!parts.length || parts.map(p => p[0]).join('') !== value) return undefined;
  return parts.reduce((sum, p) => sum + Number(p[1]) * UNIT_MS[p[2]], 0);
}

/**
 * How long a 429 asks to wait: `x-bifrost-retry-after-ms` (an upstream's),
 * `retry-after-ms` or `retry-after`, else the longest "resets every <dur>"
 * in a Bifrost rate-limit message. Null when it says nothing.
 */
export function retryAfterMs(headers: HeaderSource, body = '', now = Date.now()): number | null {
  for (const name of ['x-bifrost-retry-after-ms', 'retry-after-ms']) {
    const ms = num(headers.get(name));
    if (ms !== undefined && ms > 0) return ms;
  }
  const raw = headers.get('retry-after');
  if (raw !== null) {
    const seconds = num(raw);
    if (seconds !== undefined) return Math.max(0, seconds * 1000);
    const at = Date.parse(raw);
    if (!Number.isNaN(at)) return Math.max(0, at - now);
  }
  const windows = [...body.matchAll(/resets every ([0-9a-z.]+)/gi)].map(m => durationMs(m[1])).filter((ms): ms is number => ms !== undefined);
  return windows.length ? Math.max(...windows) : null;
}

/** A 429 body that means a spent budget or quota: waiting cannot clear it. */
const SPENT = /budget|quota|insufficient_quota|credit|billing|payment/i;

export interface GatewayFetchOptions {
  /** Told of every response's Bifrost headers. */
  onResponse(info: GatewayResponse): void;
  /** Told of each streamed response's usage, cache reads and writes included. */
  onUsage?(usage: PromptUsage): void;
  /** Told when the run sits out a rate limit, with the moment it calls again. */
  onWait(until: Date): void;
  /** Ends a wait early (Stop now, the deadline). */
  signal?: AbortSignal;
  /** Waits one run sits out in all; then the 429 goes to the model client. */
  maxWaits?: number;
  /** The longest single wait. */
  maxWaitMs?: number;
}

const RESET_MARGIN_MS = 1000;

function sleep(ms: number, signals: Array<AbortSignal | undefined | null>): Promise<void> {
  return new Promise((resolve, reject) => {
    const live = signals.filter((s): s is AbortSignal => !!s);
    const done = () => { clearTimeout(timer); for (const s of live) s.removeEventListener('abort', abort); };
    const abort = () => { done(); reject(new Error('Rate-limit wait cancelled')); };
    const timer = setTimeout(() => { done(); resolve(); }, ms);
    for (const s of live) { if (s.aborted) { abort(); return; } s.addEventListener('abort', abort, { once: true }); }
  });
}

/**
 * The fetch the model client uses: reads Bifrost's headers off each response
 * and sits out a rate limit (a 429 that is not a spent budget) before sending
 * the same request again, so the agent loop never sees a refusal that was
 * waited out. A 402 (spent budget) goes straight to the client.
 */
export function gatewayFetch(options: GatewayFetchOptions, base: typeof fetch = globalThis.fetch): typeof fetch {
  let waits = 0;
  const maxWaits = options.maxWaits ?? 3;
  const maxWaitMs = options.maxWaitMs ?? 90_000;
  return async (input, init) => {
    for (;;) {
      const response = await base(input, init);
      options.onResponse(readGatewayHeaders(response.headers));
      if (response.status !== 429 || waits >= maxWaits) return options.onUsage && response.ok ? watchUsage(response, options.onUsage) : response;
      const body = await response.clone().text().catch(() => '');
      // Bifrost's own rate limit is always waited out; another 429 only when it is no spent quota.
      const limited = response.headers.get('x-bifrost-error-type') === 'policy_rate_limited';
      if (!limited && (SPENT.test(body) || isBudgetError({ message: body }))) return response;
      const wait = (retryAfterMs(response.headers, body) ?? 60_000) + RESET_MARGIN_MS;
      if (wait > maxWaitMs) return response;
      waits++;
      options.onWait(new Date(Date.now() + wait));
      await sleep(wait, [init?.signal, options.signal]);
    }
  };
}
