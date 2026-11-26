/** Offline: the Bifrost boundary — the run's key, model and fallbacks on every call, response headers, cost from price, rate-limit waits, 402. */
import assert from 'node:assert/strict';
import { Agent } from '@strands-agents/sdk';
import { LlmService } from '../src/llm/llm.service';
import { costOf, durationMs, gatewayFetch, priceOf, readGatewayHeaders, readUsage, retryAfterMs } from '../src/llm/gateway-fetch';
import { isBudgetError } from '../src/llm/budget';
import { Secret } from '../src/observability/error-details';
import { config } from '../src/config';

// As Bifrost streams it: the usage rides on the finish_reason chunk.
const sse = (text: string) => [
  `data: ${JSON.stringify({ id: 'x', object: 'chat.completion.chunk', created: 0, model: 'm', choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }], usage: null })}`,
  `data: ${JSON.stringify({ id: 'x', object: 'chat.completion.chunk', created: 0, model: 'm', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 7, completion_tokens: 2, total_tokens: 9, prompt_tokens_details: { cached_tokens: 4, cache_write_tokens: 2 } } })}`,
  'data: [DONE]', '', ''].join('\n\n');

const ROUTE = { 'x-bifrost-request-id': 'a5c1cab3-6880-43ff-890c-a0caa1260ccc', 'x-bifrost-provider': 'upstream', 'x-bifrost-original-model': 'claude-haiku-5-5',
  'x-bifrost-resolved-model': 'claude-haiku-5-5', 'x-bifrost-routing-info-provider': 'upstream', 'x-bifrost-routing-info-model': 'claude-haiku-5-5',
  'x-bifrost-routing-info-requested-provider': 'upstream', 'x-bifrost-routing-info-requested-model': 'claude-haiku-5-5' };
const RATE_LIMITED = JSON.stringify({ type: 'request_limited', status_code: 429, error: { message: 'Rate limit exceeded: [request limit exceeded (2/2, resets every 1m)]' } });
const BUDGET = JSON.stringify({ type: 'budget_exceeded', status_code: 402, error: { message: 'Budget exceeded: team budget 30.00 USD' } });

async function main() {
  (config.gateway as { base_url: string }).base_url = 'http://bifrost.test/v1';

  // The run's key as the bearer, its model and fallbacks in the body, no `user`.
  const requests: Array<{ auth: string | null; body: any }> = [];
  const seen: any[] = [];
  const waits: Date[] = [];
  const usages: any[] = [];
  let refusals = 1;
  const base = (async (_url: any, init: any) => {
    requests.push({ auth: new Headers(init.headers).get('authorization'), body: JSON.parse(init.body) });
    // An upstream's retry hint wins over the 1 min window, so the test does not sit it out.
    if (refusals-- > 0) return new Response(RATE_LIMITED, { status: 429, headers: { 'x-bifrost-error-type': 'policy_rate_limited', 'x-bifrost-retry-after-ms': '20' } });
    return new Response(sse('xin chào'), { status: 200, headers: { 'content-type': 'text/event-stream', ...ROUTE } });
  }) as typeof fetch;
  const key = new Secret('sk-bf-run-key-0001');
  const model = new LlmService().createModel({ gateway: { key, model: 'upstream/claude-haiku-5-5', fallbacks: ['openrouter/anthropic/claude-haiku-5.5'] },
    fetch: gatewayFetch({ onResponse: info => seen.push(info), onWait: until => waits.push(until), onUsage: u => usages.push(u) }, base) });
  const result = await new Agent({ model, printer: false }).invoke('hello');
  assert.equal(result.stopReason, 'endTurn');
  assert.equal(requests.length, 2, 'the refused request goes again after the wait');
  assert.equal(requests[1].auth, 'Bearer sk-bf-run-key-0001');
  assert.equal(requests[1].body.model, 'upstream/claude-haiku-5-5');
  assert.deepEqual(requests[1].body.fallbacks, ['openrouter/anthropic/claude-haiku-5.5']);
  assert.ok(!('user' in requests[1].body), 'no end-user field');
  assert.equal(waits.length, 1, 'the run is told when it calls again (rate.waiting)');
  assert.deepEqual(usages, [{ prompt_tokens: 7, completion_tokens: 2, cache_read_tokens: 4, cache_write_tokens: 2 }], 'cache counts are read off the finish_reason chunk');
  // Strands reads usage only from a chunk without choices, so the run's counts come from this watch.
  assert.equal(result.lastMessage.content.map(b => (b as { text?: string }).text ?? '').join(''), 'xin chào', 'the model client still gets the body unchanged');
  assert.deepEqual(seen.at(-1), { request_id: ROUTE['x-bifrost-request-id'], provider: 'upstream', model: 'claude-haiku-5-5',
    requested_provider: 'upstream', requested_model: 'claude-haiku-5-5', fallback: false, error_type: undefined });
  assert.equal(seen[0].error_type, 'policy_rate_limited');

  // Usage spellings.
  assert.deepEqual(readUsage({ prompt_tokens: 10, completion_tokens: 1, cache_read_input_tokens: 6, cache_creation_input_tokens: 3 }),
    { prompt_tokens: 10, completion_tokens: 1, cache_read_tokens: 6, cache_write_tokens: 3 }, "Anthropic's spelling");
  assert.deepEqual(readUsage({ prompt_tokens: 10, prompt_tokens_details: { cache_creation_tokens: 4 } }),
    { prompt_tokens: 10, completion_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 4 });
  assert.equal(readUsage(null), undefined);

  // Cost from the price: cache reads and writes at their own price, else the input price.
  const tokens = { input_tokens: 1000, output_tokens: 100, cache_read_tokens: 2000, cache_write_tokens: 500 };
  assert.equal(costOf(tokens, { input: 2e-6, output: 1e-5, cache_read: 2e-7, cache_write: 2.5e-6 }), 0.00465);
  assert.equal(costOf(tokens, { input: 2e-6, output: 1e-5, cache_read: null, cache_write: null }), 0.008);
  assert.equal(costOf({ input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0 }, { input: 1, output: 1, cache_read: null, cache_write: null }), 0);

  // The served route's price, else the run's model's (not matched, so the runner warns).
  const prices = { 'upstream/claude-haiku-5-5': { input: 1e-6, output: 5e-6, cache_read: null, cache_write: null },
    'openrouter/anthropic/claude-haiku-5.5': { input: 2e-6, output: 6e-6, cache_read: null, cache_write: null } };
  assert.deepEqual(priceOf(prices, 'upstream/claude-haiku-5-5', 'openrouter/anthropic/claude-haiku-5.5'), { price: prices['openrouter/anthropic/claude-haiku-5.5'], matched: true });
  assert.deepEqual(priceOf(prices, 'upstream/claude-haiku-5-5', 'openrouter/other'), { price: prices['upstream/claude-haiku-5-5'], matched: false });
  assert.deepEqual(priceOf(prices, 'upstream/claude-haiku-5-5'), { price: prices['upstream/claude-haiku-5-5'], matched: true }, 'no headers: the run\'s model');

  // Headers: a fallback is a served model other than the one requested, or Bifrost's own flag.
  const headers = (h: Record<string, string>) => ({ get: (k: string) => h[k] ?? null });
  assert.equal(readGatewayHeaders(headers({ ...ROUTE, 'x-bifrost-resolved-model': 'claude-sonnet-5-5' })).fallback, true);
  assert.equal(readGatewayHeaders(headers({ ...ROUTE, 'x-bifrost-routing-info-provider': 'openrouter' })).fallback, true);
  assert.equal(readGatewayHeaders(headers({ ...ROUTE, 'x-bifrost-routing-info-is-fallback': 'true' })).fallback, true);
  assert.equal(readGatewayHeaders(headers({ ...ROUTE, 'x-bifrost-fallback-index': '1' })).fallback, true);
  assert.deepEqual(readGatewayHeaders(headers({})), { request_id: undefined, provider: undefined, model: undefined, requested_provider: undefined,
    requested_model: undefined, fallback: false, error_type: undefined });
  assert.equal(readGatewayHeaders(headers({ 'x-bifrost-provider': 'openrouter' })).provider, 'openrouter', 'the older provider header when routing info is absent');

  // The wait: an upstream's retry-after, else the window in Bifrost's message, else nothing (the fetch then waits 60 s).
  assert.equal(retryAfterMs(headers({ 'x-bifrost-retry-after-ms': '1500' })), 1500);
  assert.equal(retryAfterMs(headers({ 'retry-after-ms': '700' })), 700);
  assert.equal(retryAfterMs(headers({ 'retry-after': '2' })), 2000);
  assert.equal(retryAfterMs(headers({}), RATE_LIMITED), 60_000);
  assert.equal(retryAfterMs(headers({}), 'token limit exceeded (9/5, resets every 30s); request limit exceeded (2/2, resets every 1m)'), 60_000, 'the longest window');
  assert.equal(retryAfterMs(headers({}), 'request limit exceeded (2/2, resets every unknown)'), null);
  assert.equal(retryAfterMs(headers({})), null);
  assert.deepEqual(['1m', '30s', '1h30m', '1d', '250ms', '1M', 'unknown', ''].map(durationMs), [60_000, 30_000, 5_400_000, 86_400_000, 250, undefined, undefined, undefined]);

  // A Bifrost rate limit with no hint waits the 60 s default, which is over this limit, so the 429 goes to the client.
  const window = gatewayFetch({ onResponse: () => {}, onWait: () => assert.fail('a 61 s wait is over the limit'), maxWaitMs: 30_000 },
    (async () => new Response('{"error":{"message":"Rate limit exceeded"}}', { status: 429, headers: { 'x-bifrost-error-type': 'policy_rate_limited' } })) as typeof fetch);
  assert.equal((await window('http://x')).status, 429);

  // A spent budget (402) goes straight to the client and maps to agent_budget.
  let calls = 0;
  const spent = gatewayFetch({ onResponse: () => {}, onWait: () => assert.fail('no wait on a spent budget') },
    (async () => { calls++; return new Response(BUDGET, { status: 402, headers: { 'x-bifrost-error-type': 'policy_budget_exceeded' } }); }) as typeof fetch);
  assert.equal((await spent('http://x')).status, 402);
  assert.equal(calls, 1);
  // A 429 that is an upstream's spent quota is not waited out either; nor is a wait longer than the limit.
  const quota = gatewayFetch({ onResponse: () => {}, onWait: () => assert.fail('no wait on a spent quota') },
    (async () => new Response('{"error":{"message":"You exceeded your current quota","type":"insufficient_quota"}}', { status: 429 })) as typeof fetch);
  assert.equal((await quota('http://x')).status, 429);
  const long = gatewayFetch({ onResponse: () => {}, onWait: () => assert.fail('too long to wait'), maxWaitMs: 1000 },
    (async () => new Response('{}', { status: 429, headers: { 'retry-after': '120' } })) as typeof fetch);
  assert.equal((await long('http://x')).status, 429);
  // Stop now ends a wait.
  const stop = new AbortController();
  const waiting = gatewayFetch({ onResponse: () => {}, onWait: () => setTimeout(() => stop.abort(), 10), signal: stop.signal },
    (async () => new Response(RATE_LIMITED, { status: 429, headers: { 'x-bifrost-error-type': 'policy_rate_limited', 'retry-after': '30' } })) as typeof fetch);
  await assert.rejects(waiting('http://x'), /cancelled/);
  assert.equal(isBudgetError({ status: 402 }), true);

  // The key never serialises.
  assert.equal(JSON.stringify({ key }), '{"key":"[redacted]"}');
  assert.ok(!require('node:util').inspect({ key }).includes('sk-bf-run-key-0001'));
  assert.equal(`${key}`, '[redacted]');
  console.log('Gateway tests passed (key, model and fallbacks on the wire, no user, headers, fallback, cost from price, rate-limit wait from the window, 402, Stop now, key redacted)');
}
main().catch(e => { console.error(e); process.exitCode = 1; });
