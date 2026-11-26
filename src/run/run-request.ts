import { z } from 'zod';
import { AgentError } from '../http/agent-error';
import type { GatewayPrice } from '../llm/gateway-fetch';
import { Secret } from '../observability/error-details';
import { parseAgentConfig, type AgentConfig } from './agent-config';
import type { RunState } from './run-state';

export type ConsoleRole = 'moderator' | 'admin';
/** The console member the server runs the segment for. */
export interface ConsoleMember { id: string; role: ConsoleRole }
export type SubjectKind = 'ticket' | 'report_case' | 'account';
export interface Subject { kind: SubjectKind; id: string }
export type MentionKind = 'ticket' | 'account' | 'order' | 'listing' | 'report_case' | 'document';
/** A record a member mentioned in the conversation, by kind and id only. */
export interface Mention { kind: MentionKind; id: string }

const uuid = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i).transform(s => s.toLowerCase());

const historyEntry = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('input'), text: z.string() }),
  z.object({
    kind: z.literal('tool'), tool_use_id: z.string().min(1), name: z.string().min(1).max(128),
    input: z.unknown().optional(), status: z.enum(['success', 'error', 'failed']).transform(v => v === 'success' ? 'success' as const : 'error' as const), content: z.array(z.unknown()).optional(),
  }),
]);

const historyTurn = z.object({
  status: z.enum(['SUCCEEDED', 'FAILED', 'CANCELLED', 'TIMED_OUT']),
  question: z.string(),
  entries: z.array(historyEntry).default([]),
  answer: z.string().nullish(),
});
export type HistoryTurn = z.infer<typeof historyTurn>;

/** `provider/model`, as Bifrost routes it. */
const route = z.string().min(3).max(256).regex(/^[A-Za-z0-9_.-]+\/\S+$/);
const usdPerToken = z.number().finite().min(0);

const gateway = z.object({
  key: z.string().min(1).max(512),
  model: route,
  fallbacks: z.array(route).max(10).default([]),
  // Keyed by provider/model: the model and every fallback.
  prices: z.record(route, z.object({ input: usdPerToken, output: usdPerToken, cache_read: usdPerToken.nullish(), cache_write: usdPerToken.nullish() })),
}).refine(g => Object.prototype.hasOwnProperty.call(g.prices, g.model));

/** The run's Bifrost route: its virtual key (never logged), model, fallbacks and the price of each. */
export interface Gateway { key: Secret; model: string; fallbacks: string[]; prices: Record<string, GatewayPrice> }

const steer = z.object({ steer_id: z.string().min(1).max(64), text: z.string() });

const body = z.object({
  turn_id: uuid,
  conversation_id: uuid,
  member: z.object({ id: uuid, role: z.enum(['moderator', 'admin']) }),
  mode: z.enum(['new', 'resume']),
  question: z.string(),
  subject: z.object({ kind: z.enum(['ticket', 'report_case', 'account']), id: uuid }).nullish(),
  mentions: z.array(z.object({ kind: z.enum(['ticket', 'account', 'order', 'listing', 'report_case', 'document']), id: uuid })).max(20).nullish(),
  agent_config: z.unknown().optional(),
  gateway,
  skill: z.object({ id: z.string().min(1), name: z.string(), prompt: z.string() }).nullish(),
  history: z.array(historyTurn).max(50).default([]),
  state: z.record(z.string(), z.unknown()).nullish(),
  steers: z.array(steer).default([]),
  answers: z.string().nullish(),
  documents: z.array(z.object({ document_id: z.string().min(1), latest_version: z.number().int().min(1) })).default([]),
  control_after: z.number().int().min(0).default(0),
});

/** The state a resumed segment needs at least; the rest is the agent's own checkpoint. */
const resumeState = z.object({
  v: z.literal(1),
  question: z.string(),
  messages: z.array(z.unknown()),
  sources: z.array(z.unknown()),
  steps: z.array(z.unknown()),
  usage: z.object({ input_tokens: z.number(), output_tokens: z.number(), cost_usd: z.number() }).passthrough(),
}).passthrough();

export interface RunRequest {
  turn_id: string;
  conversation_id: string;
  member: ConsoleMember;
  mode: 'new' | 'resume';
  question: string;
  subject?: Subject;
  /** The records the conversation's questions mention, the current turn's first. */
  mentions: Mention[];
  /** Present only when the request carried one. */
  agent_config?: AgentConfig;
  /** Sent with every segment; never stored in the run state. */
  gateway: Gateway;
  skill?: { id: string; name: string; prompt: string };
  history: HistoryTurn[];
  state?: RunState;
  steers: Array<{ steer_id: string; text: string }>;
  answers?: string;
  documents: Array<{ document_id: string; latest_version: number }>;
  control_after: number;
}

/** Checks a `POST /runs` body; anything malformed is 400 bad_request. */
export function parseRunRequest(value: unknown): RunRequest {
  const parsed = body.safeParse(value);
  if (!parsed.success) throw AgentError.badRequest();
  const b = parsed.data;
  const agentConfig = b.agent_config === undefined || b.agent_config === null ? undefined : parseAgentConfig(b.agent_config);
  let state: RunState | undefined;
  if (b.mode === 'resume') {
    if (!resumeState.safeParse(b.state).success) throw AgentError.badRequest();
    state = b.state as unknown as RunState;
  } else if (!b.question.trim()) throw AgentError.badRequest();
  const g = b.gateway;
  const prices = Object.fromEntries(Object.entries(g.prices).map(([route, p]) =>
    [route, { input: p.input, output: p.output, cache_read: p.cache_read ?? null, cache_write: p.cache_write ?? null }]));
  return {
    turn_id: b.turn_id, conversation_id: b.conversation_id, member: b.member, mode: b.mode, question: b.question,
    subject: b.subject ?? undefined, mentions: b.mentions ?? [], agent_config: agentConfig,
    gateway: { key: new Secret(g.key), model: g.model, fallbacks: g.fallbacks, prices }, skill: b.skill ?? undefined, history: b.history,
    state, steers: b.steers, answers: b.answers ?? undefined, documents: b.documents, control_after: b.control_after,
  };
}
