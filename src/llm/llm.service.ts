import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { type Model } from '@strands-agents/sdk';
import { OpenAIModel } from '@strands-agents/sdk/models/openai';
import { config } from '../config';
import type { Gateway } from '../run/run-request';

export interface ModelOptions {
  /** The run's key, model and fallbacks, from the request. */
  gateway: Pick<Gateway, 'key' | 'model' | 'fallbacks'>;
  maxTokens?: number;
  /** The fetch the OpenAI client uses (Bifrost headers, rate-limit waits). */
  fetch?: typeof fetch;
}

/**
 * Builds the Strands model for a run, on Bifrost's OpenAI-compatible endpoint.
 * One model per run, so each run carries its own key, model and fetch.
 */
@Injectable()
export class LlmService implements OnModuleInit {
  private readonly log = new Logger(LlmService.name);

  onModuleInit() {
    this.log.log(`Gateway at ${config.gateway.base_url || '(not set)'}`);
  }

  createModel(options: ModelOptions): Model {
    const { max_tokens, thinking_budget } = config.model;
    const { key, model, fallbacks } = options.gateway;
    // Extended thinking needs headroom (budget < maxTokens) and temperature=1.
    const thinking = thinking_budget > 0;
    const base = options.maxTokens ?? max_tokens;
    const maxTokens = thinking ? Math.max(base, thinking_budget + 1024) : base;
    return new OpenAIModel({
      api: 'chat',
      modelId: model,
      maxTokens,
      temperature: thinking ? 1 : undefined,
      apiKey: key.reveal(),
      clientConfig: {
        baseURL: config.gateway.base_url,
        ...(options.fetch ? { fetch: options.fetch } : {}),
      },
      params: {
        // Bifrost tries these in order when the model fails.
        ...(fallbacks.length ? { fallbacks } : {}),
        ...(thinking ? { extra_body: { thinking: { type: 'enabled', budget_tokens: thinking_budget } } } : {}),
      },
    });
  }
}
