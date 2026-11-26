import { DefaultModelRetryStrategy } from '@strands-agents/sdk';

const BUDGET_MESSAGE = /budget[\s\S]{0,40}exceed|exceed[\s\S]{0,40}budget/i;

function own(value: unknown, key: string): unknown {
  if ((typeof value !== 'object' && typeof value !== 'function') || value === null) return undefined;
  try {
    const d = Object.getOwnPropertyDescriptor(value, key);
    return d && 'value' in d ? d.value : undefined;
  } catch { return undefined; }
}

/** `x-bifrost-error-type` from an SDK error's response headers, read without invoking accessors. */
function errorType(headers: unknown): unknown {
  try { return Headers.prototype.get.call(headers, 'x-bifrost-error-type'); } catch { /* a plain header record */ }
  return own(headers, 'x-bifrost-error-type') ?? own(headers, 'X-Bifrost-Error-Type');
}

/**
 * True when the call was refused because a budget is spent: a 402 (Bifrost's
 * `policy_budget_exceeded`, or an upstream out of credit), the error type
 * `budget_exceeded` or `policy_budget_exceeded`, or a "Budget exceeded"
 * message. Walks the cause chain, since the SDK rewraps provider errors.
 */
export function isBudgetError(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 5 && current; depth++) {
    const api = own(current, 'error');
    for (const value of [own(current, 'type'), own(current, 'code'), own(api, 'type'), own(api, 'code'), errorType(own(current, 'headers'))]) {
      if (typeof value === 'string' && /^(policy_)?budget_exceeded$/i.test(value)) return true;
      if (value === '402' || value === 402) return true;
    }
    if (own(current, 'status') === 402 || own(current, 'status_code') === 402) return true;
    const message = own(current, 'message');
    const apiMessage = own(api, 'message');
    if ((typeof message === 'string' && BUDGET_MESSAGE.test(message)) ||
        (typeof apiMessage === 'string' && BUDGET_MESSAGE.test(apiMessage))) return true;
    current = own(current, 'cause');
  }
  return false;
}

/** The SDK's model retry, except that a spent budget is not retried. */
export class ConsoleRetryStrategy extends DefaultModelRetryStrategy {
  protected override isRetryable(error: Error): boolean {
    return !isBudgetError(error) && super.isRetryable(error);
  }
}
