import { randomUUID } from 'node:crypto';
import { redactValue } from '../redact.js';
import type { PromptLog, Purpose, Urgency } from '../types.js';
import { isSafeBaseUrl } from './openaiCompatible.js';

/**
 * TypeSafe's Jev, a "System One" model that answers typed questions about some
 * state with calibrated probabilities instead of generated text. It only runs
 * in TypeSafe's cloud (POST /v1/systemone); there are no weights to run
 * locally. It gets no tools and can't act; it only returns probabilities.
 *
 * OpenRouter also carries Jev (beta, POST /api/alpha/decisions, same request
 * and answers), so a user's OpenRouter key works too when they have no
 * TypeSafe key.
 */
export const JEV_DEFAULT_BASE_URL = 'https://api.typesafe.ai/v1';
export const JEV_DEFAULT_MODEL = 'jev-latest';
/** Input tokens only; TypeSafe doesn't charge for output (docs, 2026-09-28). */
export const JEV_USD_PER_INPUT_TOKEN = 0.042 / 1_000_000;
/** Fixed, so an OpenRouter key only ever goes to OpenRouter. */
export const JEV_OPENROUTER_URL = 'https://openrouter.ai/api/alpha/decisions';
export const JEV_OPENROUTER_MODEL = '~typesafe/jev-latest';
/** System One answers in 70-500 ms; 5 s keeps failover snappy when Jev is unreachable. */
export const JEV_DEFAULT_TIMEOUT_MS = 5_000;

export const JEV_LABELS = {
  benign: 'Normal activity for a personal Mac: known apps, system services, developer tools.',
  unusual:
    'Not clearly bad, but a careful person would want to glance at it: rare locations, new startup items, unfamiliar hosts.',
  suspicious:
    'Looks like malware or an attacker: hidden or unsigned programs in odd places, reading browser or keychain data, persistence, strange connections.',
} as const;

export type JevLabel = keyof typeof JEV_LABELS;

export interface JevChoiceQuestion {
  readonly type: 'choice';
  readonly instructions: string;
  readonly criteria: Readonly<Record<string, string>>;
}

export interface JevDecision {
  readonly choice: string;
  readonly probabilities: Readonly<Record<string, number>>;
  readonly confidence: number;
}

export type JevDecideResult =
  | {
      readonly ok: true;
      readonly answers: Readonly<Record<string, JevDecision>>;
      readonly durationMs: number;
      readonly model: string;
      readonly logId: string;
    }
  | { readonly ok: false; readonly detail: string; readonly durationMs?: number };

export interface JevOptions {
  readonly baseUrl?: string;
  readonly model?: string;
  /** Reads the TypeSafe key from the Keychain for each call. Vigil keeps no copy. */
  readonly getApiKey: () => Promise<string | undefined>;
  /** The user's OpenRouter key, used only when there is no TypeSafe key. */
  readonly getOpenRouterApiKey?: () => Promise<string | undefined>;
  readonly log: PromptLog;
  readonly fetch?: typeof fetch;
  readonly timeoutMs?: number;
  /** This Mac's names, for the same redaction the runner gives other providers. */
  readonly redaction?: { readonly username?: string; readonly hostname?: string };
}

export interface JevAnswer {
  readonly id: string;
  readonly label: JevLabel;
  readonly probabilities: Readonly<Record<JevLabel, number>>;
  readonly confidence: number;
}

export type JevResult =
  | {
      readonly ok: true;
      readonly answers: JevAnswer[];
      readonly durationMs?: number;
      readonly model?: string;
      readonly logId?: string;
    }
  | { readonly ok: false; readonly detail: string; readonly durationMs?: number };

interface ChoiceAnswer {
  type?: string;
  choice?: string;
  probabilities?: Record<string, unknown>;
  confidence?: unknown;
}

interface SystemOneResponse {
  model?: string;
  answers?: Record<string, ChoiceAnswer>;
  /** OpenRouter adds `cost` in USD. */
  usage?: { input_tokens?: number; output_tokens?: number; cost?: number };
}

const INSTRUCTIONS =
  "The state lists events from one person's Mac that Vigil's security rules did not match, keyed by event key. " +
  'How should Vigil treat the event with key %KEY%?';

export function createJevClient(options: JevOptions) {
  let baseUrl = options.baseUrl ?? JEV_DEFAULT_BASE_URL;
  while (baseUrl.endsWith('/')) baseUrl = baseUrl.slice(0, -1);
  const model = options.model ?? JEV_DEFAULT_MODEL;
  const doFetch = options.fetch ?? fetch;

  /**
   * Ask Jev one or more typed Choice questions over one redacted state object.
   * Every Jev call in Vigil goes through here so redaction, HTTPS checks,
   * strict probability validation, latency tracking and prompt logging are
   * impossible to bypass.
   */
  async function decide(
    rawState: unknown,
    questions: Readonly<Record<string, JevChoiceQuestion>>,
    meta: {
      readonly purpose?: Purpose;
      readonly urgency?: Urgency;
      readonly itemCount?: number;
      readonly systemSummary?: string;
    } = {},
  ): Promise<JevDecideResult> {
    const questionKeys = Object.keys(questions);
    const typesafeKey = await options.getApiKey();
    const openRouterKey = typesafeKey ? undefined : await options.getOpenRouterApiKey?.();
    const route = typesafeKey
      ? { name: 'TypeSafe', url: `${baseUrl}/systemone`, model, key: typesafeKey }
      : openRouterKey
        ? {
            name: 'OpenRouter',
            url: JEV_OPENROUTER_URL,
            model: JEV_OPENROUTER_MODEL,
            key: openRouterKey,
          }
        : undefined;
    if (!route) return { ok: false, detail: 'Add a TypeSafe or OpenRouter API key.' };
    if (!isSafeBaseUrl(route.url))
      return { ok: false, detail: 'The TypeSafe address must use https.' };

    // Redact everything that leaves this computer, just like the runner does.
    const state = redactValue(rawState, options.redaction ?? {});
    const body = JSON.stringify({ model: route.model, state, questions });

    const logId = randomUUID();
    const started = Date.now();
    let outcome: 'ok' | 'quota' | 'timeout' | 'error' | 'invalid_output' = 'error';
    let detail: string | undefined;
    let usage: SystemOneResponse['usage'];
    let answeredModel = route.model;
    try {
      const res = await doFetch(route.url, {
        method: 'POST',
        headers: { authorization: `Bearer ${route.key}`, 'content-type': 'application/json' },
        body,
        signal: AbortSignal.timeout(options.timeoutMs ?? JEV_DEFAULT_TIMEOUT_MS),
      });
      const durationMs = Math.max(0, Date.now() - started);
      if (!res.ok) {
        outcome = [402, 429, 529].includes(res.status) ? 'quota' : 'error';
        detail =
          res.status === 401 || res.status === 403
            ? `${route.name} refused the API key.`
            : res.status === 402
              ? `${route.name} is out of credit.`
              : `${route.name} answered ${res.status}.`;
        return { ok: false, detail, durationMs };
      }
      const json = (await res.json()) as SystemOneResponse;
      usage = json.usage;
      if (typeof json.model === 'string' && json.model.trim()) answeredModel = json.model.trim();
      const answers: Record<string, JevDecision> = {};
      for (const k of questionKeys) {
        const q = questions[k]!;
        const validated = validateChoiceAnswer(json.answers?.[k], q.criteria);
        if (validated) answers[k] = validated;
      }
      outcome =
        Object.keys(answers).length > 0 || questionKeys.length === 0 ? 'ok' : 'invalid_output';
      if (outcome !== 'ok') detail = `${route.name} returned no usable answers.`;
      return outcome === 'ok'
        ? { ok: true, answers, durationMs, model: answeredModel, logId }
        : { ok: false, detail: detail!, durationMs };
    } catch (err) {
      const durationMs = Math.max(0, Date.now() - started);
      outcome = err instanceof Error && err.name === 'TimeoutError' ? 'timeout' : 'error';
      detail =
        outcome === 'timeout' ? `${route.name} took too long.` : `Could not reach ${route.name}.`;
      return { ok: false, detail, durationMs };
    } finally {
      const durationMs = Math.max(0, Date.now() - started);
      const input = usage?.input_tokens ?? 0;
      const itemCount = meta.itemCount ?? questionKeys.length;
      // Same prompt log as every other AI call, so Usage and the activity feed show what left the Mac.
      options.log.record({
        id: logId,
        at: started,
        purpose: meta.purpose ?? 'classify',
        urgency: meta.urgency ?? 'background',
        provider: 'jev',
        systemPrompt: meta.systemSummary ?? INSTRUCTIONS,
        userPrompt: JSON.stringify(state),
        outcome,
        billed: true,
        durationMs,
        ...(itemCount > 0 ? { itemCount } : {}),
        ...(detail ? { detail } : {}),
        ...(usage
          ? {
              usage: {
                inputTokens: input,
                cachedInputTokens: 0,
                outputTokens: usage.output_tokens ?? 0,
                costUsd:
                  typeof usage.cost === 'number' ? usage.cost : input * JEV_USD_PER_INPUT_TOKEN,
                model: answeredModel,
              },
              model: answeredModel,
            }
          : {}),
      });
    }
  }

  return {
    decide,

    /** Labels one batch: one Choice question per event, all asked of the same state in one call. */
    async label(events: ReadonlyArray<{ id: string; line: string }>): Promise<JevResult> {
      // Keys are Vigil's own (e1, e2...), so an event id never becomes part of the request shape.
      const keyOf = new Map(events.map((e, i) => [`e${i + 1}`, e.id]));
      const state = Object.fromEntries(events.map((e, i) => [`e${i + 1}`, e.line]));
      const questions: Record<string, JevChoiceQuestion> = Object.fromEntries(
        [...keyOf.keys()].map((k) => [
          k,
          { type: 'choice', instructions: INSTRUCTIONS.replace('%KEY%', k), criteria: JEV_LABELS },
        ]),
      );
      const res = await decide(state, questions, {
        purpose: 'classify',
        urgency: 'background',
        itemCount: events.length,
        systemSummary: INSTRUCTIONS,
      });
      if (!res.ok)
        return {
          ok: false,
          detail: res.detail,
          ...(res.durationMs !== undefined ? { durationMs: res.durationMs } : {}),
        };
      const answers: JevAnswer[] = [];
      for (const [k, id] of keyOf) {
        const a = res.answers[k];
        if (!a || !isLabel(a.choice)) continue;
        answers.push({
          id,
          label: a.choice,
          probabilities: {
            benign: a.probabilities.benign!,
            unusual: a.probabilities.unusual!,
            suspicious: a.probabilities.suspicious!,
          },
          confidence: a.confidence,
        });
      }
      return {
        ok: true,
        answers,
        durationMs: res.durationMs,
        model: res.model,
        logId: res.logId,
      };
    },
  };
}

export type JevClient = ReturnType<typeof createJevClient>;

function isLabel(x: unknown): x is JevLabel {
  return typeof x === 'string' && Object.hasOwn(JEV_LABELS, x);
}

function isUnitProb(x: unknown): x is number {
  return typeof x === 'number' && Number.isFinite(x) && x >= 0 && x <= 1;
}

/**
 * Strict validation for one Choice answer. Missing or out-of-range
 * probabilities or confidence are rejected instead of clamped to fake zeros,
 * so malformed answers stay unresolved rather than looking certain.
 */
function validateChoiceAnswer(
  a: ChoiceAnswer | undefined,
  criteria: Readonly<Record<string, string>>,
): JevDecision | undefined {
  if (!a || typeof a.choice !== 'string' || !Object.hasOwn(criteria, a.choice)) return undefined;
  if (!isUnitProb(a.confidence)) return undefined;
  const raw = a.probabilities;
  if (!raw || typeof raw !== 'object') return undefined;
  const probabilities: Record<string, number> = {};
  let sum = 0;
  for (const key of Object.keys(criteria)) {
    const v = raw[key];
    if (!isUnitProb(v)) return undefined;
    probabilities[key] = v;
    sum += v;
  }
  if (sum <= 0 || sum > 1.05) return undefined;
  return { choice: a.choice, probabilities, confidence: a.confidence };
}
