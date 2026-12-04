import { z } from 'zod';
import type { DetectionEngine } from '../engine.js';
import { AI_EXCLUSION_DENY } from '../agents/fields.js';
import { COMPUTED_FIELDS, KNOWN_FIELDS } from '../rules/fields.js';
import type { EventHistory } from '../state/stores.js';
import { DetectionRule, MATCH_OPS } from '../types.js';
import {
  aiMayNotChange,
  type ProposalJevReview,
  type RulePipeline,
  type SubmitResult,
} from './pipeline.js';
import { RULE_REVIEW_PROMPT } from './prompt.js';
import {
  redactCommandLine,
  redactPath,
  summarizeTelemetry,
  type FlaggedEvent,
  type JevCandidateScore,
  type TelemetrySummary,
} from './telemetry.js';

/**
 * Optional System One (Jev) hooks for the rule-suggestion engine. All calls
 * receive already-redacted summaries and are strictly advisory: Jev pre-ranks
 * candidates, flags likely noisy rules, and gives a second opinion on queued
 * proposals, but never blocks, approves, rejects or alters live rules.
 */
export interface JevRuleTriage {
  /** Pre-score redacted gap candidates (rare tools, untrusted programs, login items, listeners). */
  scoreGapCandidates?(
    items: ReadonlyArray<{ key: string; line: string }>,
  ): Promise<Readonly<Record<string, JevCandidateScore>> | undefined>;
  /** Sample recent redacted matches of noisy alert/shadow rules (0 confirmed threats) for noise rate. */
  scoreRuleNoise?(
    samples: ReadonlyArray<{ key: string; ruleName: string; line: string }>,
  ): Promise<
    Readonly<Record<string, { benign: boolean; pBenign: number; confidence: number }>> | undefined
  >;
  /** Advisory second opinion on a queued proposal's scope. Never rejects or approves. */
  reviewProposal?(proposal: {
    kind: 'new_rule' | 'tuning' | 'retire';
    ruleName: string;
    description: string;
    rationale: string;
    hits: number;
    topPrograms: string[];
  }): Promise<ProposalJevReview | undefined>;
}

/** One redacted matched event of an alert/shadow rule, for Jev proactive noise analysis. */
export interface RuleMatchSample {
  ruleId: string;
  ruleName: string;
  line: string;
}

/**
 * How detection plugs into the AI layer (@vigil/ai). The agent gets two
 * read-only tools. Its answer is a structured list of proposals, which Vigil
 * (not the agent) submits to the pipeline, where they are checked, replayed
 * and queued for the user. Nothing the agent does changes a live rule.
 *
 * The shapes here match @vigil/ai's ReadTool and RunRequest structurally, so
 * this package does not depend on it.
 */
export interface DetectionToolContext {
  engine: DetectionEngine;
  pipeline: RulePipeline;
  history: EventHistory;
  /** Events the classifier flagged that no rule matched, for the review window. */
  flagged?: (from: number, to: number) => Iterable<FlaggedEvent>;
  /** Optional recent matches of alert/shadow rules, for Jev proactive noise checks. */
  ruleMatchSamples?: (from: number, to: number, ruleIds: readonly string[]) => RuleMatchSample[];
  /** Optional Jev System One triage hooks (pre-ranking, noise scoring, proposal second opinion). */
  jevTriage?: JevRuleTriage;
  now?: () => number;
}

export interface ReadToolLike<Shape extends z.ZodRawShape = z.ZodRawShape> {
  readonly name: string;
  readonly description: string;
  readonly input: Shape;
  run(args: z.infer<z.ZodObject<Shape>>): Promise<unknown>;
}

export function ruleLanguageGuide() {
  const schema = z.toJSONSchema(DetectionRule, { io: 'input' }) as Record<string, unknown>;
  delete schema.$schema;
  return {
    ruleJsonSchema: schema,
    fields: [...KNOWN_FIELDS],
    computedFields: COMPUTED_FIELDS,
    operators: MATCH_OPS,
    constraints: [
      'Your rule id gets an "ai-" prefix. Every proposed rule starts in shadow mode; only the user makes it louder. Any mode, origin, version or dates you set are ignored.',
      'Responses that kill, block, quarantine, disable or add a Santa rule need a specific anchor: a hash, team ID, signing ID, host, address or extension ID tested with eq, in or cidr, or looked up in a list on one of those fields. A list lookup on a command line, path or URL does not count.',
      `Exclusions may not use agent, tool-request or parent fields (${AI_EXCLUSION_DENY.join(', ')}). Exclude a program by hash, or by team ID and signing ID.`,
      'Rules about watched agents and their tool requests (tagged agent-watch or agent-preflight, checking agent.tool_request, or testing an agent field) are tuned and retired only by the user; do not propose tunings or retirements for them.',
      'A behaviour-only rule may respond with process.suspend only at high or critical severity; otherwise give no response and let it alert.',
      'Responses may only contain a threat: nothing that resumes, unblocks, restores or allows.',
      'Regexes: at most 256 characters, with no backreferences, lookaheads ((?= or (?!), nested quantifiers or repeat counts above 64 ({n,m}); they run on a linear-time matcher. Use * or + rather than a large {0,n}.',
      'Prefer narrow rules. A rule that would alert more than once a day on replay is marked noisy.',
      'firstSeen means never seen on this Mac before. On a new install Vigil is still learning, so these only record at first.',
      'Write reasons in plain language for someone who is not a security expert. Use {{field.path}} to fill values from the event.',
    ],
  };
}

export function detectionReadTools(ctx: DetectionToolContext): ReadToolLike[] {
  const now = ctx.now ?? Date.now;
  const telemetry: ReadToolLike<{ sinceHours: z.ZodDefault<z.ZodNumber> }> = {
    name: 'get_telemetry_summary',
    description:
      "Read a redacted summary of recent activity on this Mac (top network talkers, unsigned programs, new login items, listeners, browser extensions, activity the event classifier flagged that no rule matched), how each detection rule is doing, and the user's notes on proposals they rejected. Use it to find gaps and noisy rules.",
    input: {
      sinceHours: z
        .number()
        .int()
        .min(1)
        .max(24 * 30)
        .default(24 * 7),
    },
    run: async ({ sinceHours }) => {
      const to = now();
      const from = to - sinceHours * 3_600_000;
      const flagged = ctx.flagged?.(from, to);
      const summary = summarizeTelemetry({
        history: ctx.history,
        engine: ctx.engine,
        pipeline: ctx.pipeline,
        ...(flagged ? { flagged } : {}),
        from,
        to,
      });
      if (ctx.jevTriage) {
        await enrichSummaryWithJev(summary, ctx, from, to);
      }
      return summary;
    },
  };
  const guide: ReadToolLike<Record<string, never>> = {
    name: 'get_rule_language',
    description:
      'Read the rule format: fields, operators, and the constraints proposals must meet. Call this before proposing.',
    input: {},
    run: async () => ruleLanguageGuide(),
  };
  return [telemetry as unknown as ReadToolLike, guide as unknown as ReadToolLike];
}

/**
 * The structured answer of a rule-review run. Every property is required and
 * rules travel as JSON text, because strict structured output (Codex) only
 * accepts schemas without optional fields or open-ended objects. Vigil parses
 * and validates the JSON itself in submitReview.
 */
export const RuleReviewOutput = z.strictObject({
  newRules: z
    .array(
      z.strictObject({
        /** The rule as a JSON object in the format from get_rule_language. */
        ruleJson: z.string().max(20_000),
        rationale: z.string().max(2000),
        evidence: z.array(z.string().max(500)).max(20),
      }),
    )
    .max(3),
  tunings: z
    .array(
      z.strictObject({
        ruleId: z.string().max(100),
        /** One condition, as JSON, to add to the rule's exclusions. */
        exclusionJson: z.string().max(5000),
        rationale: z.string().max(2000),
        evidence: z.array(z.string().max(500)).max(20),
      }),
    )
    .max(5),
  retirements: z
    .array(
      z.strictObject({
        ruleId: z.string().max(100),
        /** shadow keeps recording without alerting; disabled turns it off. */
        toMode: z.enum(['shadow', 'disabled']),
        rationale: z.string().max(2000),
        evidence: z.array(z.string().max(500)).max(20),
      }),
    )
    .max(3),
  /** One or two sentences for the user on what was proposed and why. */
  summary: z.string().max(1000),
});
export type RuleReviewOutput = z.infer<typeof RuleReviewOutput>;

function parseJson(text: string, what: string): { value?: unknown; error?: string } {
  try {
    return { value: JSON.parse(text) as unknown };
  } catch (err) {
    return {
      error: `${what} is not valid JSON: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

export interface ReviewSubmission {
  results: Array<{ kind: 'new_rule' | 'tuning' | 'retire'; ref: string; result: SubmitResult }>;
  accepted: number;
  rejected: number;
}

/** Submit a review run's proposals. Vigil does this, not the agent. */
export function submitReview(
  output: RuleReviewOutput,
  pipeline: RulePipeline,
  provider: string,
): ReviewSubmission {
  const results: ReviewSubmission['results'] = [];
  const failed = (errors: string[]): SubmitResult => ({ ok: false, errors, warnings: [] });
  for (const r of output.newRules) {
    const { value: rule, error } = parseJson(r.ruleJson, 'ruleJson');
    const ref =
      rule && typeof rule === 'object' && typeof (rule as { id?: unknown }).id === 'string'
        ? (rule as { id: string }).id
        : '(no id)';
    const result = error
      ? failed([error])
      : pipeline.submitRule({ rule, rationale: r.rationale, evidence: r.evidence }, provider);
    results.push({ kind: 'new_rule', ref, result });
  }
  for (const t of output.tunings) {
    const { value: addExclusion, error } = parseJson(t.exclusionJson, 'exclusionJson');
    const result = error
      ? failed([error])
      : pipeline.submitTuning(
          { ruleId: t.ruleId, addExclusion, rationale: t.rationale, evidence: t.evidence },
          provider,
        );
    results.push({ kind: 'tuning', ref: t.ruleId, result });
  }
  for (const r of output.retirements) {
    results.push({
      kind: 'retire',
      ref: r.ruleId,
      result: pipeline.submitRetirement(
        { ruleId: r.ruleId, toMode: r.toMode, rationale: r.rationale, evidence: r.evidence },
        provider,
      ),
    });
  }
  const accepted = results.filter((r) => r.result.ok).length;
  return { results, accepted, rejected: results.length - accepted };
}

/** What a runner (@vigil/ai's AiRunner) must accept. */
export interface AnalyzeRunner {
  run<T>(req: {
    purpose: 'analyze';
    urgency: 'background';
    instructions: string;
    data: unknown;
    output: z.ZodType<T>;
    tools?: readonly ReadToolLike[];
    deadlineMs: number;
  }): Promise<
    { ok: true; value: T; provider: string } | { ok: false; reason: string; detail?: string }
  >;
}

/**
 * One scheduled rule review: the agent reads, answers with proposals, Vigil
 * submits them. If some fail the checks, the agent gets one more run with the
 * errors so it can fix them.
 */
export async function runRuleReview(
  runner: AnalyzeRunner,
  ctx: DetectionToolContext,
  opts: {
    deadlineMs?: number;
    /** A candidate prompt (benchmark only). */
    instructions?: string;
  } = {},
): Promise<{ ok: boolean; submissions: ReviewSubmission[]; summary?: string; error?: string }> {
  const tools = detectionReadTools(ctx);
  const deadlineMs = opts.deadlineMs ?? 5 * 60_000;
  const submissions: ReviewSubmission[] = [];
  let data: unknown = {};
  let summary: string | undefined;
  for (let round = 0; round < 2; round++) {
    const res = await runner.run({
      purpose: 'analyze',
      urgency: 'background',
      instructions: opts.instructions ?? RULE_REVIEW_PROMPT,
      data,
      output: RuleReviewOutput,
      tools,
      deadlineMs,
    });
    if (!res.ok) {
      const out: { ok: boolean; submissions: ReviewSubmission[]; summary?: string; error: string } =
        {
          ok: submissions.length > 0,
          submissions,
          error: res.detail ? `${res.reason}: ${res.detail}` : res.reason,
        };
      if (summary !== undefined) out.summary = summary;
      return out;
    }
    summary = res.value.summary;
    const sub = submitReview(res.value, ctx.pipeline, res.provider);
    submissions.push(sub);
    // Advisory Jev second opinion on each queued proposal: enriches the review
    // card and warns if a change looks overly broad. Never rejects or approves.
    if (ctx.jevTriage?.reviewProposal) {
      for (const item of sub.results) {
        if (!item.result.ok || !item.result.proposalId) continue;
        const prop = ctx.pipeline.get(item.result.proposalId);
        if (!prop || prop.status !== 'awaiting_review') continue;
        try {
          const rev = await ctx.jevTriage.reviewProposal({
            kind: prop.kind,
            ruleName: prop.rule.name,
            description: prop.rule.description,
            rationale: prop.rationale,
            hits: prop.replay?.hits ?? 0,
            topPrograms: (prop.replay?.topPrograms ?? [])
              .slice(0, 5)
              .map((t) => redactPath(t.program)),
          });
          if (rev) {
            const broadWarn =
              rev.verdict === 'broad' && rev.probability >= 0.7 && rev.confidence >= 0.6
                ? `Jev flagged this change as potentially broad (${Math.round(rev.probability * 100)}%) — verify it targets only the intended behavior.`
                : undefined;
            ctx.pipeline.attachJevReview(prop.id, rev, broadWarn);
          }
        } catch {
          // Advisory only: never interrupt a review if Jev is unavailable.
        }
      }
    }
    const failed = sub.results.filter(
      (r) => !r.result.ok && !r.result.final && r.result.errors.length > 0,
    );
    if (failed.length === 0) break;
    data = {
      previousAttemptFailedChecks: failed.map((f) => ({
        kind: f.kind,
        ref: f.ref,
        errors: f.result.errors,
      })),
      note: 'Fix these and resubmit only the ones you still believe in. The accepted ones are already queued.',
    };
  }
  const out: { ok: boolean; submissions: ReviewSubmission[]; summary?: string } = {
    ok: true,
    submissions,
  };
  if (summary !== undefined) out.summary = summary;
  return out;
}

const MAX_GAP_CANDIDATES = 24;
const MAX_NOISE_SAMPLES = 12;

/**
 * Use Jev (System One) to pre-rank gap candidates and measure proactive noise
 * on eligible alert/shadow rules before the LLM reviews them. Fails open to the
 * original summary whenever Jev is unavailable.
 */
async function enrichSummaryWithJev(
  summary: TelemetrySummary,
  ctx: DetectionToolContext,
  from: number,
  to: number,
): Promise<void> {
  const triage = ctx.jevTriage;
  if (!triage) return;

  if (triage.scoreGapCandidates) {
    const items: Array<{
      key: string;
      line: string;
      apply: (score: JevCandidateScore) => void;
    }> = [];
    for (const [i, r] of summary.rareToolCommands.slice(0, 10).entries()) {
      items.push({
        key: `t${i}`,
        line: `rare tool ${r.program}: ${r.example} (seen ${r.count}x)`,
        apply: (s) => {
          r.jevRisk = s;
        },
      });
    }
    for (const [i, u] of summary.untrustedPrograms.slice(0, 8).entries()) {
      items.push({
        key: `u${i}`,
        line: `untrusted program ${u.program} [${u.signing}]${u.fromInternet ? ' downloaded from internet' : ''} (${u.launches} launches)`,
        apply: (s) => {
          u.jevRisk = s;
        },
      });
    }
    for (const [i, l] of summary.newLoginItems.slice(0, 3).entries()) {
      items.push({
        key: `p${i}`,
        line: `new startup item ${l.item} runs ${l.program}`,
        apply: (s) => {
          l.jevRisk = s;
        },
      });
    }
    for (const [i, n] of summary.listeners.slice(0, 3).entries()) {
      items.push({
        key: `l${i}`,
        line: `network listener ${n.program} port ${n.port ?? '?'}`,
        apply: (s) => {
          n.jevRisk = s;
        },
      });
    }
    const batch = items.slice(0, MAX_GAP_CANDIDATES);
    if (batch.length > 0) {
      try {
        const scores = await triage.scoreGapCandidates(
          batch.map((b) => ({ key: b.key, line: b.line })),
        );
        if (scores) {
          for (const b of batch) {
            const s = scores[b.key];
            if (s) b.apply(s);
          }
          const byRisk = (a: { jevRisk?: JevCandidateScore }, b: { jevRisk?: JevCandidateScore }) =>
            (b.jevRisk?.pSuspicious ?? -1) - (a.jevRisk?.pSuspicious ?? -1);
          summary.rareToolCommands.sort(byRisk);
          summary.untrustedPrograms.sort(byRisk);
          summary.newLoginItems.sort(byRisk);
          summary.listeners.sort(byRisk);
        }
      } catch {
        // Advisory only: keep unranked summary on failure.
      }
    }
  }

  if (triage.scoreRuleNoise && ctx.ruleMatchSamples) {
    const eligibleRuleIds = summary.rules
      .filter((r) => {
        if (r.fired < 3 || r.confirmed > 0) return false;
        const rule = ctx.engine.getRule(r.id);
        if (!rule) return false;
        return aiMayNotChange(rule, ctx.engine.modeOf(rule)) === undefined;
      })
      .sort((a, b) => b.fired - a.fired)
      .slice(0, 4)
      .map((r) => r.id);
    if (eligibleRuleIds.length > 0) {
      try {
        const rawSamples = ctx
          .ruleMatchSamples(from, to, eligibleRuleIds)
          .slice(0, MAX_NOISE_SAMPLES);
        if (rawSamples.length > 0) {
          const keyed = rawSamples.map((s, i) => ({
            key: `m${i}`,
            ruleId: s.ruleId,
            ruleName: s.ruleName,
            line: redactCommandLine(s.line),
          }));
          const scored = await triage.scoreRuleNoise(
            keyed.map(({ key, ruleName, line }) => ({ key, ruleName, line })),
          );
          if (scored) {
            const agg = new Map<string, { sampled: number; benign: number; probSum: number }>();
            for (const k of keyed) {
              const ans = scored[k.key];
              if (!ans) continue;
              const cur = agg.get(k.ruleId) ?? { sampled: 0, benign: 0, probSum: 0 };
              cur.sampled++;
              if (ans.benign) cur.benign++;
              cur.probSum += ans.pBenign;
              agg.set(k.ruleId, cur);
            }
            for (const r of summary.rules) {
              const a = agg.get(r.id);
              if (a && a.sampled > 0) {
                r.jevNoise = {
                  sampled: a.sampled,
                  ratedBenign: a.benign,
                  avgBenignProb: Number((a.probSum / a.sampled).toFixed(3)),
                };
              }
            }
          }
        }
      } catch {
        // Advisory only: ignore noise-scoring errors.
      }
    }
  }
}
