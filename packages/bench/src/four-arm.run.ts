/**
 * Four-arm benchmark comparing:
 *   1. Hand-written rules alone (Vigil's deterministic `builtinRules`)
 *   2. LLM alone (Claude Haiku 4.5, and Claude Sonnet 5.5 on held-out sensors)
 *   3. Jev alone (`~typesafe/jev-latest`, calibrated System One)
 *   4. Jev + LLM (Jev-first + selective LLM escalation on uncertain/skipped events)
 *   + Directly measured Deployable Vigil Stacks (Rules -> app `labelKey` filter -> AI)
 *   + Optional Part 2: Exploratory replay-coverage Rule Review A/B (LLM alone vs Jev + LLM)
 *
 * Run:
 *   VIGIL_BENCH_FOUR_ARM=1 OPENROUTER_API_KEY=... pnpm --filter @vigil/bench bench:four-arm
 *   VIGIL_BENCH_FOUR_ARM=1 VIGIL_BENCH_INCLUDE_REVIEW=1 OPENROUTER_API_KEY=... pnpm --filter @vigil/bench bench:four-arm
 */
import { tmpdir } from 'node:os';
import {
  createAiRunner,
  createApiAdapter,
  createEventClassifier,
  createJevClient,
  defaultAiSettings,
  eventLine,
  JEV_LABELS,
  type JevChoiceQuestion,
  type LabelledEvent,
  type PromptLogEntry,
} from '@vigil/ai';
import type { SensorEvent } from '@vigil/core';
import {
  DetectionEngine,
  macosCoreRules,
  memoryStores,
  RulePipeline,
  runRuleReview,
  type FlaggedEvent,
  type JevRuleTriage,
  type RuleMatchSample,
  type StoredEventLabel,
} from '@vigil/detection';
import { describe, expect, it } from 'vitest';
import {
  buildFourArmCorpus,
  overlapAndSignificance,
  scoreAiArm,
  scoreRulesArm,
  type ArmSummary,
  type CorpusEvent,
  type FourArmCorpus,
  type FourArmSplit,
} from './four-arm.js';
import { START, type Telemetry } from './detection.js';
import { labelKey } from './labels.js';
import { writeResult } from './report.js';
import { gradeRules, missedBySensors, queuedRules, scenariosFor } from './review.js';
import { rng } from './rng.js';
import { throughSensors } from './sensors.js';
import { workday } from './workday.js';

const ON = process.env['VIGIL_BENCH_FOUR_ARM'] === '1';
const INCLUDE_REVIEW = process.env['VIGIL_BENCH_INCLUDE_REVIEW'] === '1';
const TRIALS = Math.max(1, Number(process.env['VIGIL_BENCH_TRIALS'] ?? 3));
const BATCH = 20;
const HAIKU_MODEL = process.env['VIGIL_BENCH_HAIKU_MODEL'] ?? 'anthropic/claude-haiku-4.5';
const SONNET_MODEL = process.env['VIGIL_BENCH_SONNET_MODEL'] ?? 'anthropic/claude-sonnet-5.5';
const OPENROUTER_BASE = 'https://openrouter.ai/api/v1';

function makeOpenRouterRunner(model: string, log: PromptLogEntry[]) {
  const base = defaultAiSettings(tmpdir());
  return createAiRunner({
    settings: {
      ...base,
      mode: 'cloud',
      order: ['api'],
      api: { ...base.api, enabled: true, baseUrl: OPENROUTER_BASE, model },
      quota: { backgroundSharePercent: 100 },
    },
    adapters: [
      createApiAdapter({
        baseUrl: OPENROUTER_BASE,
        model,
        getApiKey: async () => process.env['OPENROUTER_API_KEY'],
      }),
    ],
    log: { record: (e) => void log.push(e) },
  });
}

function makeJev(log: PromptLogEntry[]) {
  return createJevClient({
    getApiKey: async () => process.env['TYPESAFE_API_KEY'] || undefined,
    getOpenRouterApiKey: async () => process.env['OPENROUTER_API_KEY'] || undefined,
    log: { record: (e) => void log.push(e) },
    timeoutMs: 30_000,
  });
}

interface ArmRunOutput {
  readonly summary: ArmSummary;
  readonly labels: Map<string, LabelledEvent>;
  readonly log: PromptLogEntry[];
}

async function runClassifierArm(opts: {
  arm: string;
  label: string;
  corpus: FourArmCorpus;
  /** Exact subset of corpus events sent to the classifier (all events, or deployable unmatched+appSends). */
  eventsToSend: readonly CorpusEvent[];
  isHybrid: boolean;
  stackOnRules?: boolean;
  requireAppFilter?: boolean;
  includeWorthALook?: boolean;
  includeContinuousAuroc?: boolean;
  includeThresholdSweep?: boolean;
  build: (log: PromptLogEntry[]) => ReturnType<typeof createEventClassifier>;
}): Promise<ArmRunOutput> {
  const log: PromptLogEntry[] = [];
  const clf = opts.build(log);
  const labels = new Map<string, LabelledEvent>();
  const batchMs: number[] = [];
  let failedBatches = 0;
  const startedAll = Date.now();

  for (let i = 0; i < opts.eventsToSend.length; i += BATCH) {
    const slice = opts.eventsToSend.slice(i, i + BATCH).map((x) => x.event);
    const t0 = Date.now();
    const res = await clf.classify(slice);
    batchMs.push(Date.now() - t0);
    if (res.ok) {
      for (const l of res.labels) labels.set(l.eventId, l);
    } else {
      failedBatches++;
    }
  }

  const totalWallSeconds = (Date.now() - startedAll) / 1000;
  const inputTokens = log.reduce((s, e) => s + (e.usage?.inputTokens ?? 0), 0);
  const outputTokens = log.reduce((s, e) => s + (e.usage?.outputTokens ?? 0), 0);
  const costUsd = log.reduce((s, e) => s + (e.usage?.costUsd ?? 0), 0);
  const escalatedEvents = opts.isHybrid
    ? [...labels.values()].filter((l) => l.escalated).length
    : undefined;

  const summary = scoreAiArm({
    arm: opts.arm,
    label: opts.label,
    executionMode: 'measured',
    corpus: opts.corpus,
    labels,
    batchMs,
    failedBatches,
    totalWallSeconds,
    inputTokens,
    outputTokens,
    costUsd,
    eventsSentToAi: opts.eventsToSend.length,
    isHybrid: opts.isHybrid,
    ...(escalatedEvents !== undefined ? { escalatedEvents } : {}),
    ...(opts.stackOnRules ? { stackOnRules: true } : {}),
    ...(opts.requireAppFilter ? { requireAppFilter: true } : {}),
    ...(opts.includeWorthALook ? { includeWorthALook: true } : {}),
    ...(opts.includeContinuousAuroc ? { includeContinuousAuroc: true } : {}),
    ...(opts.includeThresholdSweep ? { includeThresholdSweep: true } : {}),
  });

  console.log(
    `[four-arm] ${opts.corpus.split}/${opts.corpus.telemetry} ${opts.arm}: ` +
      `sent=${opts.eventsToSend.length} (${summary.batches}b/${summary.failedBatches}err) ` +
      `flag=${summary.flagged.attackScenariosCaught}/${summary.flagged.attackScenariosVisible} ` +
      `susp=${summary.suspicious.attackScenariosCaught}/${summary.suspicious.attackScenariosVisible} ` +
      `laFP=${summary.flagged.lookalikesFalseAlerted}/${summary.flagged.lookalikesVisible} ` +
      `routineFP=${(summary.flagged.routineWorkdayFpr * 100).toFixed(1)}% ` +
      `hardFP=${(summary.flagged.hardWorkdayFpr * 100).toFixed(1)}% ` +
      `med=${summary.medianBatchMs}ms cost=$${summary.costUsd.toFixed(5)}` +
      (summary.escalatedEvents !== undefined
        ? ` esc=${summary.escalatedEvents}/${opts.eventsToSend.length}`
        : ''),
  );

  return { summary, labels, log };
}

interface MultiTrialStats {
  readonly trials: number;
  readonly flaggedCaught: { readonly mean: number; readonly min: number; readonly max: number };
  readonly suspiciousCaught: { readonly mean: number; readonly min: number; readonly max: number };
  readonly lookalikeFpFlagged: {
    readonly mean: number;
    readonly min: number;
    readonly max: number;
  };
  readonly routineFprFlagged: { readonly mean: number; readonly min: number; readonly max: number };
  readonly routineFprSuspicious: {
    readonly mean: number;
    readonly min: number;
    readonly max: number;
  };
  readonly hardFprFlagged: { readonly mean: number; readonly min: number; readonly max: number };
  readonly hardFprSuspicious: { readonly mean: number; readonly min: number; readonly max: number };
  readonly costPer1kUsd: { readonly mean: number; readonly min: number; readonly max: number };
  readonly escalationRate?: { readonly mean: number; readonly min: number; readonly max: number };
}

function summarizeTrials(runs: readonly ArmSummary[]): MultiTrialStats {
  const agg = (xs: readonly number[], digits = 2) => ({
    mean: Number((xs.reduce((a, b) => a + b, 0) / xs.length).toFixed(digits)),
    min: Number(Math.min(...xs).toFixed(digits)),
    max: Number(Math.max(...xs).toFixed(digits)),
  });
  const esc = runs.map((r) => r.escalationRate).filter((x): x is number => x !== undefined);
  return {
    trials: runs.length,
    flaggedCaught: agg(runs.map((r) => r.flagged.attackScenariosCaught)),
    suspiciousCaught: agg(runs.map((r) => r.suspicious.attackScenariosCaught)),
    lookalikeFpFlagged: agg(runs.map((r) => r.flagged.lookalikesFalseAlerted)),
    routineFprFlagged: agg(
      runs.map((r) => r.flagged.routineWorkdayFpr),
      4,
    ),
    routineFprSuspicious: agg(
      runs.map((r) => r.suspicious.routineWorkdayFpr),
      4,
    ),
    hardFprFlagged: agg(
      runs.map((r) => r.flagged.hardWorkdayFpr),
      4,
    ),
    hardFprSuspicious: agg(
      runs.map((r) => r.suspicious.hardWorkdayFpr),
      4,
    ),
    costPer1kUsd: agg(
      runs.map((r) => r.costPer1kEventsUsd),
      4,
    ),
    ...(esc.length === runs.length ? { escalationRate: agg(esc, 4) } : {}),
  };
}

async function runRepeatedArm(
  trials: number,
  runOnce: () => Promise<ArmRunOutput>,
): Promise<{ first: ArmRunOutput; allSummaries: ArmSummary[]; multiTrial?: MultiTrialStats }> {
  const outputs: ArmRunOutput[] = [];
  for (let t = 0; t < trials; t++) outputs.push(await runOnce());
  const allSummaries = outputs.map((o) => o.summary);
  return {
    first: outputs[0]!,
    allSummaries,
    ...(trials > 1 ? { multiTrial: summarizeTrials(allSummaries) } : {}),
  };
}

/**
 * Serializes per-event predictions for post-hoc verification without leaking
 * held-out scenario names (uses anonymous scenario indices on `heldout`).
 */
function buildPerEventRecords(
  corpus: FourArmCorpus,
  armLabels: Readonly<Record<string, ReadonlyMap<string, LabelledEvent>>>,
) {
  const scenarioIdx = new Map<string, number>();
  corpus.scenarios.forEach((s, i) => scenarioIdx.set(s.id, i));
  corpus.lookalikes.forEach((l, i) => scenarioIdx.set(l.id, i));

  return corpus.events.map((e, eventIndex) => {
    const predictions: Record<string, unknown> = {};
    for (const [arm, map] of Object.entries(armLabels)) {
      const l = map.get(e.id);
      if (!l) continue;
      predictions[arm] = {
        label: l.label,
        score: Number(l.score.toFixed(4)),
        by: l.by,
        ...(l.escalated ? { escalated: true } : {}),
        ...(l.probabilities ? { probabilities: l.probabilities } : {}),
        ...(l.confidence !== undefined ? { confidence: l.confidence } : {}),
      };
    }
    return {
      index: eventIndex,
      group: e.group,
      ...(corpus.split === 'train'
        ? { scenarioId: e.scenarioId }
        : { scenarioIndex: scenarioIdx.get(e.scenarioId) ?? null }),
      isWorkdayLookalike: e.isWorkdayLookalike,
      dailyWeight: Number(e.dailyWeight.toFixed(4)),
      appSends: e.appSends,
      ruleAlerted: e.ruleAlerted,
      ruleNoticed: e.ruleNoticed,
      ruleBlocked: e.ruleBlocked,
      predictions,
    };
  });
}

async function runCorpusComparison(opts: {
  split: FourArmSplit;
  telemetry: Telemetry;
  includeSonnet: boolean;
  trials: number;
  runDeployableStacks: boolean;
}) {
  const corpus = buildFourArmCorpus({ split: opts.split, telemetry: opts.telemetry });
  const rulesSummary = scoreRulesArm(corpus);
  const deployableSubset = corpus.events.filter((e) => !e.ruleAlerted && e.appSends);

  const jevRep = await runRepeatedArm(opts.trials, () =>
    runClassifierArm({
      arm: 'jev',
      label: 'Jev alone (~typesafe/jev-latest)',
      corpus,
      eventsToSend: corpus.events,
      isHybrid: false,
      includeWorthALook: true,
      includeContinuousAuroc: true,
      includeThresholdSweep: true,
      build: (log) =>
        createEventClassifier({
          jev: makeJev(log),
          maxEventsPerBatch: BATCH,
          maxBatchesPerHour: 10_000,
        }),
    }),
  );

  const haikuRep = await runRepeatedArm(opts.trials, () =>
    runClassifierArm({
      arm: 'llm_haiku',
      label: `LLM alone (${HAIKU_MODEL})`,
      corpus,
      eventsToSend: corpus.events,
      isHybrid: false,
      build: (log) =>
        createEventClassifier({
          runner: makeOpenRouterRunner(HAIKU_MODEL, log),
          runnerIsLocal: false,
          maxEventsPerBatch: BATCH,
          maxBatchesPerHour: 10_000,
          deadlineMs: 120_000,
        }),
    }),
  );

  const jevHaikuRep = await runRepeatedArm(opts.trials, () =>
    runClassifierArm({
      arm: 'jev_haiku',
      label: `Jev + LLM (${HAIKU_MODEL} selective escalation)`,
      corpus,
      eventsToSend: corpus.events,
      isHybrid: true,
      includeWorthALook: true,
      build: (log) =>
        createEventClassifier({
          jev: makeJev(log),
          escalate: makeOpenRouterRunner(HAIKU_MODEL, log),
          maxEventsPerBatch: BATCH,
          maxBatchesPerHour: 10_000,
          deadlineMs: 120_000,
        }),
    }),
  );

  const arms: ArmSummary[] = [
    rulesSummary,
    haikuRep.first.summary,
    jevRep.first.summary,
    jevHaikuRep.first.summary,
  ];
  const multiTrial: Record<string, MultiTrialStats> = {};
  if (jevRep.multiTrial) multiTrial['jev'] = jevRep.multiTrial;
  if (haikuRep.multiTrial) multiTrial['llm_haiku'] = haikuRep.multiTrial;
  if (jevHaikuRep.multiTrial) multiTrial['jev_haiku'] = jevHaikuRep.multiTrial;

  const perEventMap: Record<string, ReadonlyMap<string, LabelledEvent>> = {
    jev: jevRep.first.labels,
    llm_haiku: haikuRep.first.labels,
    jev_haiku: jevHaikuRep.first.labels,
  };

  let sonnetRep: Awaited<ReturnType<typeof runRepeatedArm>> | undefined;
  let jevSonnetRep: Awaited<ReturnType<typeof runRepeatedArm>> | undefined;
  if (opts.includeSonnet) {
    sonnetRep = await runRepeatedArm(opts.trials, () =>
      runClassifierArm({
        arm: 'llm_sonnet',
        label: `Frontier LLM alone (${SONNET_MODEL})`,
        corpus,
        eventsToSend: corpus.events,
        isHybrid: false,
        build: (log) =>
          createEventClassifier({
            runner: makeOpenRouterRunner(SONNET_MODEL, log),
            runnerIsLocal: false,
            maxEventsPerBatch: BATCH,
            maxBatchesPerHour: 10_000,
            deadlineMs: 180_000,
          }),
      }),
    );
    jevSonnetRep = await runRepeatedArm(opts.trials, () =>
      runClassifierArm({
        arm: 'jev_sonnet',
        label: `Jev + Frontier LLM (${SONNET_MODEL} selective escalation)`,
        corpus,
        eventsToSend: corpus.events,
        isHybrid: true,
        includeWorthALook: true,
        build: (log) =>
          createEventClassifier({
            jev: makeJev(log),
            escalate: makeOpenRouterRunner(SONNET_MODEL, log),
            maxEventsPerBatch: BATCH,
            maxBatchesPerHour: 10_000,
            deadlineMs: 180_000,
          }),
      }),
    );
    arms.push(sonnetRep.first.summary, jevSonnetRep.first.summary);
    if (sonnetRep.multiTrial) multiTrial['llm_sonnet'] = sonnetRep.multiTrial;
    if (jevSonnetRep.multiTrial) multiTrial['jev_sonnet'] = jevSonnetRep.multiTrial;
    perEventMap['llm_sonnet'] = sonnetRep.first.labels;
    perEventMap['jev_sonnet'] = jevSonnetRep.first.labels;
  }

  // Directly measured Deployable Vigil Stacks: deterministic rules first, then ONLY
  // unmatched events that pass the desktop app's `labelKey` filter (`appSends`).
  if (opts.runDeployableStacks) {
    const depJev = await runClassifierArm({
      arm: 'deploy_rules+jev',
      label: 'Deployable Vigil (Rules + labelKey + Jev)',
      corpus,
      eventsToSend: deployableSubset,
      isHybrid: false,
      stackOnRules: true,
      requireAppFilter: true,
      includeWorthALook: true,
      build: (log) =>
        createEventClassifier({
          jev: makeJev(log),
          maxEventsPerBatch: BATCH,
          maxBatchesPerHour: 10_000,
        }),
    });
    const depJevHaiku = await runClassifierArm({
      arm: 'deploy_rules+jev_haiku',
      label: `Deployable Vigil (Rules + labelKey + Jev + ${HAIKU_MODEL})`,
      corpus,
      eventsToSend: deployableSubset,
      isHybrid: true,
      stackOnRules: true,
      requireAppFilter: true,
      includeWorthALook: true,
      build: (log) =>
        createEventClassifier({
          jev: makeJev(log),
          escalate: makeOpenRouterRunner(HAIKU_MODEL, log),
          maxEventsPerBatch: BATCH,
          maxBatchesPerHour: 10_000,
          deadlineMs: 120_000,
        }),
    });
    arms.push(depJev.summary, depJevHaiku.summary);
    perEventMap['deploy_rules+jev'] = depJev.labels;
    perEventMap['deploy_rules+jev_haiku'] = depJevHaiku.labels;

    if (opts.includeSonnet) {
      const depJevSonnet = await runClassifierArm({
        arm: 'deploy_rules+jev_sonnet',
        label: `Deployable Vigil (Rules + labelKey + Jev + ${SONNET_MODEL})`,
        corpus,
        eventsToSend: deployableSubset,
        isHybrid: true,
        stackOnRules: true,
        requireAppFilter: true,
        includeWorthALook: true,
        build: (log) =>
          createEventClassifier({
            jev: makeJev(log),
            escalate: makeOpenRouterRunner(SONNET_MODEL, log),
            maxEventsPerBatch: BATCH,
            maxBatchesPerHour: 10_000,
            deadlineMs: 180_000,
          }),
      });
      arms.push(depJevSonnet.summary);
      perEventMap['deploy_rules+jev_sonnet'] = depJevSonnet.labels;
    }
  }

  // Post-hoc upper-bound compositions (all sensor events, no `labelKey` filter; clearly marked 'composition').
  const compose = (arm: string, label: string, run: ArmRunOutput, isHybrid: boolean, wal = false) =>
    scoreAiArm({
      arm,
      label,
      executionMode: 'composition',
      corpus,
      labels: run.labels,
      batchMs: [],
      failedBatches: run.summary.failedBatches,
      totalWallSeconds: run.summary.totalWallSeconds,
      inputTokens: run.summary.inputTokens,
      outputTokens: run.summary.outputTokens,
      costUsd: run.summary.costUsd,
      eventsSentToAi: corpus.events.length,
      isHybrid,
      ...(isHybrid
        ? {
            escalatedEvents: corpus.events.filter(
              (e) => !e.ruleAlerted && run.labels.get(e.id)?.escalated,
            ).length,
          }
        : {}),
      stackOnRules: true,
      includeWorthALook: wal,
    });

  arms.push(
    compose(
      'comp_rules+jev',
      'Upper-bound union: Rules + Jev (no labelKey filter)',
      jevRep.first,
      false,
      true,
    ),
    compose(
      'comp_rules+llm_haiku',
      `Upper-bound union: Rules + ${HAIKU_MODEL}`,
      haikuRep.first,
      false,
    ),
    compose(
      'comp_rules+jev_haiku',
      `Upper-bound union: Rules + Jev + ${HAIKU_MODEL}`,
      jevHaikuRep.first,
      true,
      true,
    ),
  );
  if (sonnetRep && jevSonnetRep) {
    arms.push(
      compose(
        'comp_rules+llm_sonnet',
        `Upper-bound union: Rules + ${SONNET_MODEL}`,
        sonnetRep.first,
        false,
      ),
      compose(
        'comp_rules+jev_sonnet',
        `Upper-bound union: Rules + Jev + ${SONNET_MODEL}`,
        jevSonnetRep.first,
        true,
        true,
      ),
    );
  }

  const overlapFlagged = overlapAndSignificance(corpus, {
    rules: new Set(rulesSummary.flagged.caughtScenarioIndices),
    llm: new Set(haikuRep.first.summary.flagged.caughtScenarioIndices),
    jev: new Set(jevRep.first.summary.flagged.caughtScenarioIndices),
    jev_llm: new Set(jevHaikuRep.first.summary.flagged.caughtScenarioIndices),
    ...(sonnetRep
      ? { sonnet: new Set(sonnetRep.first.summary.flagged.caughtScenarioIndices) }
      : {}),
    ...(jevSonnetRep
      ? { jev_sonnet: new Set(jevSonnetRep.first.summary.flagged.caughtScenarioIndices) }
      : {}),
  });
  const overlapSuspicious = overlapAndSignificance(corpus, {
    rules: new Set(rulesSummary.suspicious.caughtScenarioIndices),
    llm: new Set(haikuRep.first.summary.suspicious.caughtScenarioIndices),
    jev: new Set(jevRep.first.summary.suspicious.caughtScenarioIndices),
    jev_llm: new Set(jevHaikuRep.first.summary.suspicious.caughtScenarioIndices),
    ...(sonnetRep
      ? { sonnet: new Set(sonnetRep.first.summary.suspicious.caughtScenarioIndices) }
      : {}),
    ...(jevSonnetRep
      ? { jev_sonnet: new Set(jevSonnetRep.first.summary.suspicious.caughtScenarioIndices) }
      : {}),
  });

  const missedScenarios = corpus.scenarios.filter((s) => !s.ruleCaughtAny && !s.unseen);
  const byId = new Map(corpus.events.map((e) => [e.id, e]));
  const appFilterReachable = missedScenarios.filter((s) =>
    s.eventIds.some((id) => byId.get(id)?.appSends),
  ).length;

  return {
    summary: {
      split: opts.split,
      telemetry: opts.telemetry,
      counts: corpus.counts,
      rulesEvalMs: corpus.rulesEvalMs,
      rulesDailyWorkload: corpus.rulesDailyWorkload,
      appFilterDiagnostic: {
        missedVisibleScenarios: missedScenarios.length,
        reachableByAppLabelFilter: appFilterReachable,
      },
      arms,
      ...(Object.keys(multiTrial).length > 0 ? { multiTrial } : {}),
      overlapFlagged,
      overlapSuspicious,
    },
    events: buildPerEventRecords(corpus, perEventMap),
  };
}

/** Builds a real `JevRuleTriage` backed by `createJevClient` (exact same prompts as desktop `ai.ts`). */
function makeBenchJevTriage(jev: ReturnType<typeof createJevClient>): JevRuleTriage {
  return {
    scoreGapCandidates: async (items) => {
      if (items.length === 0) return undefined;
      const state = Object.fromEntries(items.map((it) => [it.key, it.line]));
      const questions: Record<string, JevChoiceQuestion> = Object.fromEntries(
        items.map((it) => [
          it.key,
          {
            type: 'choice',
            instructions: `The state lists redacted candidate behaviors on one person's Mac that no security rule currently covers. How risky is candidate ${it.key}?`,
            criteria: JEV_LABELS,
          },
        ]),
      );
      const res = await jev.decide(state, questions, {
        purpose: 'analyze',
        urgency: 'background',
        itemCount: items.length,
        systemSummary: 'Jev pre-ranked unmatched rule-gap candidates before rule review.',
      });
      if (!res.ok) return undefined;
      const out: Record<
        string,
        { label: 'benign' | 'unusual' | 'suspicious'; pSuspicious: number; confidence: number }
      > = {};
      for (const it of items) {
        const a = res.answers[it.key];
        if (!a) continue;
        if (a.choice !== 'benign' && a.choice !== 'unusual' && a.choice !== 'suspicious') continue;
        out[it.key] = {
          label: a.choice,
          pSuspicious: Number((a.probabilities['suspicious'] ?? 0).toFixed(3)),
          confidence: Number(a.confidence.toFixed(3)),
        };
      }
      return out;
    },
    scoreRuleNoise: async (samples) => {
      if (samples.length === 0) return undefined;
      const state = Object.fromEntries(
        samples.map((s) => [s.key, { rule: s.ruleName, event: s.line }]),
      );
      const criteria = {
        benign_false_positive:
          'Normal, expected activity on a personal Mac that triggered a noisy rule (false positive).',
        genuinely_suspicious:
          'Genuinely risky or attacker-like behavior that the rule was right to flag.',
        ambiguous: 'Not enough context to tell whether this match is benign or suspicious.',
      } as const;
      const questions: Record<string, JevChoiceQuestion> = Object.fromEntries(
        samples.map((s) => [
          s.key,
          {
            type: 'choice',
            instructions: `Event ${s.key} matched an alert/shadow detection rule on a personal Mac. Is this match a benign false positive or genuinely suspicious?`,
            criteria,
          },
        ]),
      );
      const res = await jev.decide(state, questions, {
        purpose: 'analyze',
        urgency: 'background',
        itemCount: samples.length,
        systemSummary: 'Jev sampled recent rule matches to detect noisy alert/shadow rules.',
      });
      if (!res.ok) return undefined;
      const out: Record<string, { benign: boolean; pBenign: number; confidence: number }> = {};
      for (const s of samples) {
        const a = res.answers[s.key];
        if (!a) continue;
        out[s.key] = {
          benign: a.choice === 'benign_false_positive',
          pBenign: Number((a.probabilities['benign_false_positive'] ?? 0).toFixed(3)),
          confidence: Number(a.confidence.toFixed(3)),
        };
      }
      return out;
    },
    reviewProposal: async (proposal) => {
      const criteria = {
        targeted:
          'Narrow, specific change tied to clear indicators or behavior with low risk of noise or hiding real threats.',
        broad:
          'Overly broad condition or exclusion that would match ordinary apps or hide unrelated attacks.',
        unclear: 'Insufficient evidence to judge whether the scope is narrow or broad.',
      } as const;
      const res = await jev.decide(
        { proposal },
        {
          scope: {
            type: 'choice',
            instructions:
              'Evaluate the proposed detection-rule change in state.proposal. Is its scope narrowly targeted or overly broad?',
            criteria,
          },
        },
        {
          purpose: 'analyze',
          urgency: 'background',
          itemCount: 1,
          systemSummary: 'Jev gave an advisory scope check on a queued rule suggestion.',
        },
      );
      if (!res.ok) return undefined;
      const a = res.answers['scope'];
      if (!a || (a.choice !== 'targeted' && a.choice !== 'broad' && a.choice !== 'unclear'))
        return undefined;
      return {
        verdict: a.choice,
        probability: Number((a.probabilities[a.choice] ?? 0).toFixed(3)),
        confidence: Number(a.confidence.toFixed(3)),
        durationMs: res.durationMs,
      };
    },
  };
}

function flaggedFromEvent(
  ev: SensorEvent,
  label: 'unusual' | 'suspicious',
  extra: Partial<FlaggedEvent> = {},
): (FlaggedEvent & { ts: number }) | undefined {
  const p = 'process' in ev ? ev.process : undefined;
  const subject =
    ev.kind === 'network.connection'
      ? `${p?.path ?? 'unknown'} -> ${ev.remoteAddress}`
      : ev.kind === 'persistence' || ev.kind === 'file' || ev.kind === 'system.alert'
        ? (ev.path ?? p?.path)
        : ev.kind === 'browser.extension'
          ? ev.extensionId
          : p?.path;
  if (!subject) return undefined;
  const commandLine =
    ev.kind === 'persistence'
      ? ev.programArgs?.join(' ')
      : p?.args && p.args.length > 1
        ? p.args.join(' ')
        : undefined;
  return {
    ts: ev.ts,
    kind: ev.kind,
    subject,
    label,
    ...(commandLine ? { commandLine } : {}),
    ...extra,
  };
}

function blindDedupKey(ev: SensorEvent): string {
  const p = 'process' in ev ? ev.process : undefined;
  switch (ev.kind) {
    case 'network.connection': {
      const target =
        ev.remoteHost ??
        (ev.remotePort === 443 || ev.remotePort === 80 ? 'ip-web' : ev.remoteAddress);
      return `net:${p?.path ?? ''}:${target}:${ev.remotePort ?? ''}`;
    }
    case 'process.exec':
      return `exec:${p?.path ?? ''}:${(p?.args ?? []).slice(0, 3).join(' ').replace(/\d+/g, '#')}`;
    case 'persistence':
      return `persist:${ev.mechanism}:${ev.path}:${(ev.programArgs ?? []).slice(0, 2).join(' ')}`;
    case 'file':
      return `file:${ev.op}:${p?.path ?? ''}:${ev.path.slice(0, ev.path.lastIndexOf('/'))}`;
    case 'network.listen':
      return `listen:${p?.path ?? ''}:${ev.localPort}`;
    case 'browser.extension':
      return `ext:${ev.browser}:${ev.extensionId}`;
    default:
      return `${ev.kind}:${p?.path ?? ''}`;
  }
}

/**
 * Part 2 (Exploratory Replay-Coverage Pilot): compares LLM-only vs Jev+LLM rule review
 * on the same 15-day held-out episode. Note: this matches `review.ts`'s design, which
 * measures replay coverage of attacks observed in the episode rather than cross-attack
 * generalization to unseen attack families.
 */
async function runRuleReviewComparison(seeds: readonly number[]) {
  const DAY = 86_400_000;
  const HISTORY_DAYS = 15;
  const LEARNING_DAYS = 7;
  const REVIEW_WINDOW_DAYS = 7;
  const missed = new Set(missedBySensors('heldout'));
  const hiddenScenarios = scenariosFor('heldout').filter((s) => missed.has(s.id));

  const results: Array<{
    seed: number;
    llmOnly: Record<string, unknown>;
    jevPlusLlm: Record<string, unknown>;
  }> = [];

  for (const seed of seeds) {
    const r = rng(1000 + seed);
    const end = START + HISTORY_DAYS * DAY;
    const windowStart = end - REVIEW_WINDOW_DAYS * DAY;
    const attackAt = new Map(
      hiddenScenarios.map((s) => [s.id, end - r.int(1, 6 * 24) * 3_600_000 - r.int(0, 3_599_999)]),
    );
    const timeline: Array<{ ev: SensorEvent; attack: boolean }> = [];
    for (let day = 0; day < HISTORY_DAYS; day++) {
      for (const w of workday('developer', START + day * DAY, r)) {
        for (const ev of throughSensors(w.event)) timeline.push({ ev, attack: false });
      }
    }
    for (const s of hiddenScenarios) {
      for (const ev of s.events(attackAt.get(s.id)!).flatMap((e) => throughSensors(e))) {
        timeline.push({ ev, attack: true });
      }
    }
    timeline.sort((a, b) => a.ev.ts - b.ev.ts);

    const jevLog: PromptLogEntry[] = [];
    const jevClient = makeJev(jevLog);
    const jevClassifier = createEventClassifier({
      jev: jevClient,
      maxEventsPerBatch: BATCH,
      maxBatchesPerHour: 10_000,
    });

    const buildEnv = () => {
      const stores = memoryStores();
      const engine = new DetectionEngine([...macosCoreRules], stores, {
        learningUntil: START + LEARNING_DAYS * DAY,
        recordHistory: true,
        safety: { selfPaths: ['/Applications/Vigil at Home.app'] },
      });
      const unmatchedUnique: Array<{ ev: SensorEvent; attack: boolean }> = [];
      const matchedSamples = new Map<string, RuleMatchSample[]>();
      const sentKeys = new Set<string>();
      for (const item of timeline) {
        const ds = engine.evaluate(item.ev);
        if (ds.length > 0) {
          if (item.ev.ts >= windowStart) {
            for (const d of ds) {
              const arr = matchedSamples.get(d.match.ruleId) ?? [];
              if (arr.length < 4) {
                arr.push({
                  ruleId: d.match.ruleId,
                  ruleName: engine.getRule(d.match.ruleId)?.name ?? d.match.ruleId,
                  line: eventLine(item.ev),
                });
                matchedSamples.set(d.match.ruleId, arr);
              }
            }
          }
          continue;
        }
        if (item.ev.ts < windowStart) continue;
        if (labelKey(item.ev) === undefined) continue;
        const k = blindDedupKey(item.ev);
        if (sentKeys.has(k)) continue;
        sentKeys.add(k);
        unmatchedUnique.push(item);
      }
      return { stores, engine, unmatchedUnique, matchedSamples };
    };

    // Arm A: LLM-only (no Jev leads, no Jev triage, no replay label coverage).
    const envA = buildEnv();
    const pipelineA = new RulePipeline(envA.engine, envA.stores.history, undefined, {
      now: () => end,
    });
    const logA: PromptLogEntry[] = [];
    const runnerA = makeOpenRouterRunner(SONNET_MODEL, logA);
    const tA0 = Date.now();
    const resA = await runRuleReview(
      runnerA,
      {
        engine: envA.engine,
        pipeline: pipelineA,
        history: envA.stores.history,
        flagged: () => [],
        now: () => end,
      },
      { deadlineMs: 4 * 60_000 },
    );
    const llmOnlyReviewSeconds = Number(((Date.now() - tA0) / 1000).toFixed(2));
    const rulesA = queuedRules(pipelineA).map((p) => p.rule);
    const gradeA = gradeRules('heldout', rulesA);

    // Arm B: Jev + LLM (real Jev leads + gap pre-ranking + proactive rule noise + replay coverage + advisory scope).
    const envB = buildEnv();
    const storedLabels = new Map<string, StoredEventLabel>();
    const jevFlagged: Array<FlaggedEvent & { ts: number; attack: boolean }> = [];
    const tJev0 = Date.now();
    for (let i = 0; i < envB.unmatchedUnique.length; i += BATCH) {
      const sliceItems = envB.unmatchedUnique.slice(i, i + BATCH);
      const slice = sliceItems.map((x) => x.ev);
      const rJev = await jevClassifier.classify(slice);
      if (!rJev.ok) continue;
      for (const l of rJev.labels) {
        storedLabels.set(l.eventId, {
          label: l.label,
          score: l.score,
          by: l.by,
          probabilities: l.probabilities,
          confidence: l.confidence,
        });
        if (l.label === 'unusual' || l.label === 'suspicious') {
          const item = sliceItems.find((x) => x.ev.id === l.eventId);
          if (!item) continue;
          const f = flaggedFromEvent(item.ev, l.label, {
            by: 'jev',
            score: l.score,
            ...(l.probabilities ? { pSuspicious: l.probabilities.suspicious } : {}),
            ...(l.confidence !== undefined ? { confidence: l.confidence } : {}),
            ...(l.model ? { model: l.model } : {}),
          });
          if (f) jevFlagged.push({ ...f, attack: item.attack });
        }
      }
    }
    const jevLabelSeconds = Number(((Date.now() - tJev0) / 1000).toFixed(2));

    const pipelineB = new RulePipeline(envB.engine, envB.stores.history, undefined, {
      now: () => end,
      labelOf: (id) => storedLabels.get(id),
    });
    const logB: PromptLogEntry[] = [];
    const runnerB = makeOpenRouterRunner(SONNET_MODEL, logB);
    const tB0 = Date.now();
    const resB = await runRuleReview(
      runnerB,
      {
        engine: envB.engine,
        pipeline: pipelineB,
        history: envB.stores.history,
        flagged: (from, to) => jevFlagged.filter((f) => f.ts >= from && f.ts <= to),
        ruleMatchSamples: (_from, _to, ruleIds) =>
          ruleIds.flatMap((id) => envB.matchedSamples.get(id) ?? []),
        jevTriage: makeBenchJevTriage(jevClient),
        now: () => end,
      },
      { deadlineMs: 4 * 60_000 },
    );
    const jevPlusLlmReviewSeconds = Number(((Date.now() - tB0) / 1000).toFixed(2));
    const queuedB = queuedRules(pipelineB);
    const gradeB = gradeRules(
      'heldout',
      queuedB.map((p) => p.rule),
    );

    // Strip held-out attack scenario IDs from saved output (counts only).
    results.push({
      seed,
      llmOnly: {
        ok: resA.ok,
        ...(resA.error ? { error: resA.error } : {}),
        queued: rulesA.length,
        reviewWallSeconds: llmOnlyReviewSeconds,
        costUsd: Number(logA.reduce((s, e) => s + (e.usage?.costUsd ?? 0), 0).toFixed(6)),
        caughtCount: gradeA.caught.length,
        hiddenAttacksTotal: gradeA.missed,
        recall: gradeA.recall,
        falseAlertsPerDay: gradeA.falseAlertsPerDay,
        lookalikeHits: gradeA.lookalikeHits,
        score: gradeA.score,
      },
      jevPlusLlm: {
        ok: resB.ok,
        ...(resB.error ? { error: resB.error } : {}),
        queued: queuedB.length,
        jevUniqueEventsScreened: envB.unmatchedUnique.length,
        jevFlaggedLeads: jevFlagged.length,
        jevFlaggedAttackLeads: jevFlagged.filter((f) => f.attack).length,
        jevLabelSeconds,
        reviewWallSeconds: jevPlusLlmReviewSeconds,
        jevCostUsd: Number(jevLog.reduce((s, e) => s + (e.usage?.costUsd ?? 0), 0).toFixed(6)),
        llmCostUsd: Number(logB.reduce((s, e) => s + (e.usage?.costUsd ?? 0), 0).toFixed(6)),
        proposalsWithJevCoverage: queuedB.filter((p) => p.jev && p.jev.flagged > 0).length,
        proposalsWithJevReview: queuedB.filter((p) => p.jevReview !== undefined).length,
        caughtCount: gradeB.caught.length,
        hiddenAttacksTotal: gradeB.missed,
        recall: gradeB.recall,
        falseAlertsPerDay: gradeB.falseAlertsPerDay,
        lookalikeHits: gradeB.lookalikeHits,
        score: gradeB.score,
      },
    });
  }

  return {
    evaluationType: 'replay_coverage_pilot',
    model: SONNET_MODEL,
    hiddenAttacksTotal: hiddenScenarios.length,
    seeds: results,
  };
}

describe.skipIf(!ON)('four-arm detection & rule-review benchmark', () => {
  it('measures hand rules, LLM alone, Jev alone, Jev+LLM, and deployable Vigil stacks', async () => {
    const heldoutSensors = await runCorpusComparison({
      split: 'heldout',
      telemetry: 'sensors',
      includeSonnet: true,
      trials: TRIALS,
      runDeployableStacks: true,
    });
    const heldoutIdeal = await runCorpusComparison({
      split: 'heldout',
      telemetry: 'ideal',
      includeSonnet: false,
      trials: 1,
      runDeployableStacks: false,
    });
    const trainSensors = await runCorpusComparison({
      split: 'train',
      telemetry: 'sensors',
      includeSonnet: false,
      trials: 1,
      runDeployableStacks: false,
    });

    const payload = {
      at: new Date().toISOString(),
      platform: `${process.platform}-${process.arch}`,
      trialsOnHeldoutSensors: TRIALS,
      models: {
        jev: '~typesafe/jev-latest',
        haiku: HAIKU_MODEL,
        sonnet: SONNET_MODEL,
      },
      methodologyNotes: {
        baselineSetup:
          'Attack and look-alike scenarios evaluate on an empty post-learning baseline (matching detection.ts); workday events evaluate on a 7-day warmed baseline. Santa block decisions count as rule alerts for all groups.',
        stratifiedWorkday:
          'The 180-event workday sample is stratified across routine events and rare hard look-alikes; routineWorkdayFpr and hardWorkdayFpr are reported separately alongside frequency-weighted estFalseFlagsPerDay and full runWorkload rulesDailyWorkload.',
        networkAddresses:
          'Built-in attack fixtures use TEST-NET IPs (203.0.113.x / 192.0.2.x) while workday traffic uses public cloud prefixes; AI recall on network-only scenarios may partially benefit from recognizable documentation IPs.',
        heldoutHygiene:
          'Held-out per-scenario IDs are omitted from saved JSON (counts and anonymous indices only); tuning agents must not read held-out result files.',
      },
      comparisons: {
        heldoutSensors: heldoutSensors.summary,
        heldoutIdeal: heldoutIdeal.summary,
        trainSensors: trainSensors.summary,
      },
    };

    const summaryPath = writeResult('four-arm', payload);
    const eventsPath = writeResult('four-arm-events', {
      at: payload.at,
      heldoutSensors: heldoutSensors.events,
      heldoutIdeal: heldoutIdeal.events,
      trainSensors: trainSensors.events,
    });
    console.log(`FOUR_ARM_RESULTS_WRITTEN: ${summaryPath}`);
    console.log(`FOUR_ARM_EVENTS_WRITTEN: ${eventsPath}`);
    expect(heldoutSensors.summary.arms.length).toBeGreaterThanOrEqual(4);
  });

  it.skipIf(!INCLUDE_REVIEW)(
    'compares LLM-only vs Jev+LLM rule suggestion engine on held-out episodes',
    async () => {
      const seeds = (process.env['VIGIL_BENCH_REVIEW_SEEDS'] ?? '1,2')
        .split(',')
        .map((s) => Number(s.trim()))
        .filter((n) => Number.isFinite(n) && n > 0);
      const ruleReview = await runRuleReviewComparison(seeds);
      const path = writeResult('four-arm-review', {
        at: new Date().toISOString(),
        platform: `${process.platform}-${process.arch}`,
        ruleReview,
      });
      console.log(`FOUR_ARM_REVIEW_WRITTEN: ${path}`);
      expect(ruleReview.seeds.length).toBe(seeds.length);
    },
  );
});
