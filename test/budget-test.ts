/** Offline: Bifrost's budget refusal, through the real OpenAI model provider and a fake fetch. */
import assert from 'node:assert/strict';
import { Agent } from '@strands-agents/sdk';
import { OpenAIModel } from '@strands-agents/sdk/models/openai';
import { isBudgetError, ConsoleRetryStrategy } from '../src/llm/budget';
import { gatewayFetch } from '../src/llm/gateway-fetch';

// What Bifrost returns when the team's (agent's) budget is spent.
const BIFROST_BUDGET = { type: 'budget_exceeded', status_code: 402, error: { message: 'Budget exceeded: team budget 30.00 USD exhausted' } };
const BUDGET_HEADERS = { 'x-bifrost-error-type': 'policy_budget_exceeded' };

async function providerError(status: number, body: unknown, headers: Record<string, string> = {}): Promise<unknown> {
  let requests = 0;
  const base = (async () => { requests++; return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } }); }) as typeof fetch;
  const model = new OpenAIModel({
    api: 'chat', modelId: 'upstream/claude-sonnet-5-5', apiKey: 'test-key',
    clientConfig: { baseURL: 'http://127.0.0.1:1/v1', maxRetries: 0, fetch: gatewayFetch({ onResponse: () => {}, onWait: () => assert.fail('no wait') }, base) },
  });
  const agent = new Agent({ model, printer: false, retryStrategy: new ConsoleRetryStrategy() });
  try { await agent.invoke('hello'); } catch (error) { return { error, requests }; }
  assert.fail('the provider error must reach the caller');
}

async function main() {
  const budget = await providerError(402, BIFROST_BUDGET, BUDGET_HEADERS) as { error: unknown; requests: number };
  assert.equal(isBudgetError(budget.error), true, "Bifrost's 402 maps to agent_budget");
  assert.equal(budget.requests, 1, 'a spent budget is not retried');

  // The header alone, or the message alone, is enough.
  assert.equal(isBudgetError({ status: 400, headers: new Headers(BUDGET_HEADERS) }), true);
  assert.equal(isBudgetError({ headers: { 'x-bifrost-error-type': 'policy_budget_exceeded' } }), true);
  assert.equal(isBudgetError(new Error('Budget exceeded: team budget 30.00 USD exhausted')), true);

  // An upstream out of credit passes through as a 402 too.
  const credit = await providerError(402, { error: { message: 'This request requires more credits', type: 'invalid_request_error', code: 402 } }) as { error: unknown; requests: number };
  assert.equal(isBudgetError(credit.error), true, 'an upstream 402 maps to agent_budget');
  assert.equal(credit.requests, 1, 'a 402 is not retried');

  const limited = await providerError(400, { type: 'request_limited', status_code: 429, error: { message: 'Rate limit exceeded: [request limit exceeded (2/2, resets every 1m)]' } },
    { 'x-bifrost-error-type': 'policy_rate_limited' }) as { error: unknown };
  assert.equal(isBudgetError(limited.error), false, 'a rate limit is no budget');
  const blocked = await providerError(403, { type: 'model_blocked', error: { message: 'Model not allowed for this virtual key' } }, { 'x-bifrost-error-type': 'policy_model_blocked' }) as { error: unknown };
  assert.equal(isBudgetError(blocked.error), false);
  const server = await providerError(500, { error: { message: 'Internal Server Error', type: 'internal_error' } }) as { error: unknown };
  assert.equal(isBudgetError(server.error), false);

  // Shapes seen through wrappers: a cause chain, the type alone, a code.
  assert.equal(isBudgetError(Object.assign(new Error('wrapped'), { cause: Object.assign(new Error('x'), { type: 'budget_exceeded' }) })), true);
  assert.equal(isBudgetError({ error: { code: 'budget_exceeded' } }), true);
  assert.equal(isBudgetError(new Error('rate limit exceeded')), false);
  assert.equal(isBudgetError(undefined), false);
  console.log('Budget mapping tests passed (Bifrost 402 through the provider, header and message, no retry, wrappers)');
}
main().catch(e => { console.error(e); process.exitCode = 1; });
