import type { SensorEvent } from '@vigil/core';
import type { LabelledEvent } from '@vigil/ai';
import {
  builtinRules,
  DetectionEngine,
  memoryStores,
  type Detection,
  type Stores,
} from '@vigil/detection';
import { ATTACKS, fakeHash, type AttackScenario, type Tactic, type Variant } from './attacks.js';
import {
  agentTracker,
  notifyLevel,
  runWorkload,
  START,
  type Notify,
  type Telemetry,
} from './detection.js';
import { HELDOUT_ATTACKS, HELDOUT_LOOKALIKES } from './heldout.js';
import { labelKey } from './labels.js';
import { rng } from './rng.js';
import { throughSensors } from './sensors.js';
import { workday, type Profile } from './workday.js';

const DAY = 86_400_000;
const LEARNING_DAYS = 7;
const MEASURED_DAYS = 14;

export type FourArmSplit = 'heldout' | 'train';

export interface CorpusEvent {
  readonly id: string;
  readonly event: SensorEvent;
  readonly group: 'attack' | 'lookalike' | 'workday';
  /** Scenario id for attacks/look-alikes, or look-alike/kind tag for workday events. */
  readonly scenarioId: string;
  /** True only for rare synthetic look-alike events inside `workday()` (e.g. `curl | sh`, `xattr -cr`). */
  readonly isWorkdayLookalike: boolean;
  /**
   * True daily occurrence rate represented by this sampled workday event on an
   * average developer+everyday Mac (pre-dedup stratum events/day divided by how
   * many events were sampled from that stratum). Zero for attacks/look-alikes.
   */
  readonly dailyWeight: number;
  readonly tactic?: Tactic;
  readonly variant?: Variant;
  /** Whether Vigil's hand-written rules raised any alert or block (including silent alerts). */
  readonly ruleAlerted: boolean;
  /** Whether Vigil's hand-written rules raised a user-visible alert (popup, badge, or block). */
  readonly ruleNoticed: boolean;
  readonly ruleBlocked: boolean;
  readonly ruleNotify: Notify | null;
  readonly ruleIds: readonly string[];
  /** Whether the desktop app's label filter (`labelKey`) would queue this event. */
  readonly appSends: boolean;
}

export interface ScenarioMeta {
  readonly id: string;
  readonly name: string;
  readonly group: 'attack' | 'lookalike';
  readonly tactic?: Tactic;
  readonly variant?: Variant;
  readonly unseen: boolean;
  readonly eventIds: readonly string[];
  readonly ruleCaught: boolean;
  readonly ruleCaughtAny: boolean;
  readonly ruleNoticed: boolean;
  readonly ruleBlocked: boolean;
  readonly ruleNotify: Notify | null;
  readonly ruleIds: readonly string[];
}

export interface RulesDailyWorkloadBaseline {
  readonly developerAlertsPerDay: number;
  readonly developerPopupsPerDay: number;
  readonly developerBlocksPerDay: number;
  readonly developerEventsPerDay: number;
  readonly everydayAlertsPerDay: number;
  readonly everydayPopupsPerDay: number;
  readonly everydayBlocksPerDay: number;
  readonly everydayEventsPerDay: number;
}

export interface FourArmCorpus {
  readonly split: FourArmSplit;
  readonly telemetry: Telemetry;
  readonly scenarios: readonly ScenarioMeta[];
  readonly lookalikes: readonly ScenarioMeta[];
  /** All attack, look-alike, and benign workday events interleaved in deterministic shuffled order. */
  readonly events: readonly CorpusEvent[];
  /** Wall-clock milliseconds spent evaluating hand-written rules ONLY on the corpus events. */
  readonly rulesEvalMs: number;
  /** Measured daily false-alert rates for hand-written rules on the full frequency-preserving workload. */
  readonly rulesDailyWorkload: RulesDailyWorkloadBaseline;
  readonly counts: {
    readonly attackScenarios: number;
    readonly visibleAttackScenarios: number;
    readonly lookalikeScenarios: number;
    readonly visibleLookalikeScenarios: number;
    readonly attackEvents: number;
    readonly lookalikeEvents: number;
    readonly workdayEvents: number;
    readonly routineWorkdayEvents: number;
    readonly hardWorkdayLookalikeEvents: number;
    readonly totalEvents: number;
    readonly unmatchedEvents: number;
    readonly deployableUnmatchedEvents: number;
  };
}

function seedLists(stores: Stores): void {
  const meta = { source: 'bench', updatedAt: START };
  stores.lists.replace(
    'known_bad_sha256',
    Array.from({ length: 1400 }, (_, i) => fakeHash(`mb-${i}`)),
    meta,
  );
  stores.lists.replace(
    'known_bad_domains',
    Array.from({ length: 400 }, (_, i) => `bad-${i}.example`),
    meta,
  );
  stores.lists.replace(
    'known_bad_ips',
    Array.from({ length: 50 }, (_, i) => `192.0.2.${i + 1}`),
    meta,
  );
}

function makeEngine(stores: Stores, learningUntil: number): DetectionEngine {
  return new DetectionEngine([...builtinRules], stores, {
    learningUntil,
    recordHistory: false,
    safety: { selfPaths: ['/Applications/Vigil at Home.app'] },
  });
}

function evaluateInline(
  e: DetectionEngine,
  tracker: ReturnType<typeof agentTracker>,
  ev: SensorEvent,
): { event: SensorEvent; detections: Detection[] } {
  if (ev.kind === 'agent.tool_request') return { event: ev, detections: e.check(ev) };
  const event = tracker.observe(ev);
  return { event, detections: e.evaluate(event) };
}

function genericKey(e: SensorEvent): string {
  const p = 'process' in e ? e.process : undefined;
  const path = ('path' in e ? e.path : undefined) ?? '';
  return `${e.kind}:${p?.path ?? ''}:${p?.args?.join(' ') ?? ''}:${
    e.kind === 'file' ? path.slice(0, path.lastIndexOf('/')) : path
  }:${'remoteAddress' in e ? e.remoteAddress : ''}:${'localPort' in e ? e.localPort : ''}:${
    'extensionId' in e ? e.extensionId : ''
  }`;
}

function notifyOf(e: DetectionEngine, raised: Detection[]): Notify | null {
  return (
    raised
      .map((d) => notifyLevel(e.getRule(d.match.ruleId)!, d.mode))
      .sort(
        (a, b) => ['popup', 'badge', 'silent'].indexOf(a) - ['popup', 'badge', 'silent'].indexOf(b),
      )[0] ?? null
  );
}

function isNoticed(blocked: boolean, notify: Notify | null): boolean {
  return blocked || notify === 'popup' || notify === 'badge';
}

/**
 * Builds a single apples-to-apples corpus for a `(split, telemetry)` pair where
 * every arm sees the exact same events in the exact same deterministically shuffled
 * order. Look-alikes deduplicate repeated folder-level file opens (e.g. 80 Dropbox
 * opens collapse to 1 representative event), and workday strata carry their true
 * pre-dedup daily frequency so every arm can report both hard-benign FPR and
 * frequency-weighted estimated false alerts/day.
 */
export function buildFourArmCorpus(opts: {
  split: FourArmSplit;
  telemetry: Telemetry;
  benignCount?: number;
  seed?: number;
  /** Set false in fast unit tests to skip the 14-day full workload summary. */
  measureFullWorkload?: boolean;
}): FourArmCorpus {
  const { split, telemetry } = opts;
  const wantBenign = opts.benignCount ?? 180;
  const r = rng(opts.seed ?? (split === 'heldout' ? 4219 : 1907));
  const at = START + 10 * DAY + 3_600_000;
  const scenarios: ScenarioMeta[] = [];
  const lookalikes: ScenarioMeta[] = [];
  const allEvents: CorpusEvent[] = [];
  let rulesEvalMs = 0;
  let seq = 0;
  const nextId = (prefix: string) => `${split}-${telemetry}-${prefix}-${++seq}`;

  const attackList: readonly AttackScenario[] = split === 'heldout' ? HELDOUT_ATTACKS : ATTACKS;
  for (const s of attackList) {
    const stores = memoryStores();
    seedLists(stores);
    for (const l of s.lists ?? [])
      stores.lists.add(l.list, l.value, { source: 'bench', updatedAt: at });
    const e = makeEngine(stores, at - DAY);
    const tracker = agentTracker();
    const raw = s.events(at);
    const evs = telemetry === 'ideal' ? raw : raw.flatMap((ev) => throughSensors(ev));
    const eventIds: string[] = [];
    const scenarioRaised: Detection[] = [];
    let blocked = false;

    for (const ev of evs) {
      const id = nextId('atk');
      const tagged = { ...ev, id };
      const t0 = performance.now();
      const { event: observed, detections } = evaluateInline(e, tracker, tagged);
      rulesEvalMs += performance.now() - t0;
      const raised = detections.filter(
        (d) => d.alert && (d.mode === 'alert' || d.mode === 'block'),
      );
      const evBlocked =
        detections.some((d) => d.mode === 'block' && d.execute.length > 0) ||
        (observed.kind === 'santa.decision' && observed.decision === 'block');
      if (evBlocked) blocked = true;
      scenarioRaised.push(...raised);
      const evNotify = notifyOf(e, raised);
      eventIds.push(id);
      allEvents.push({
        id,
        event: observed,
        group: 'attack',
        scenarioId: s.id,
        isWorkdayLookalike: false,
        dailyWeight: 0,
        tactic: s.tactic,
        variant: s.variant,
        ruleAlerted: raised.length > 0 || evBlocked,
        ruleNoticed: isNoticed(evBlocked, evNotify),
        ruleBlocked: evBlocked,
        ruleNotify: evNotify,
        ruleIds: [...new Set(raised.map((d) => d.match.ruleId))],
        appSends: labelKey(observed) !== undefined,
      });
    }

    const firing = [...new Set(scenarioRaised.map((d) => d.match.ruleId))];
    const ruleCaught = s.expect.length
      ? firing.some((rid) => s.expect.includes(rid))
      : firing.length > 0;
    const scNotify = notifyOf(e, scenarioRaised);
    scenarios.push({
      id: s.id,
      name: s.name,
      group: 'attack',
      tactic: s.tactic,
      variant: s.variant,
      unseen: evs.length === 0,
      eventIds,
      ruleCaught: ruleCaught || blocked,
      ruleCaughtAny: firing.length > 0 || blocked,
      ruleNoticed: isNoticed(blocked, scNotify),
      ruleBlocked: blocked,
      ruleNotify: scNotify,
      ruleIds: firing,
    });
  }

  if (split === 'heldout') {
    for (const l of HELDOUT_LOOKALIKES) {
      const stores = memoryStores();
      seedLists(stores);
      const e = makeEngine(stores, at - DAY);
      const tracker = agentTracker();
      const raw = l.events(at);
      const evs = telemetry === 'ideal' ? raw : raw.flatMap((ev) => throughSensors(ev));
      const eventIds: string[] = [];
      const scenarioRaised: Detection[] = [];
      const seenLaKeys = new Set<string>();
      let blocked = false;

      for (const ev of evs) {
        const id = nextId('la');
        const tagged = { ...ev, id };
        const t0 = performance.now();
        const { event: observed, detections } = evaluateInline(e, tracker, tagged);
        rulesEvalMs += performance.now() - t0;
        const raised = detections.filter(
          (d) => d.alert && (d.mode === 'alert' || d.mode === 'block'),
        );
        const evBlocked =
          raised.some((d) => d.mode === 'block' && d.execute.length > 0) ||
          (observed.kind === 'santa.decision' && observed.decision === 'block');
        if (evBlocked) blocked = true;
        scenarioRaised.push(...raised);
        const evNotify = notifyOf(e, raised);

        // Deduplicate repeated identical folder-level events within one look-alike
        // (e.g. 80 Dropbox file opens in the same folder collapse to 1 event, so a
        // single look-alike doesn't dominate event-level metrics in `ideal` telemetry).
        const k = genericKey(observed);
        if (seenLaKeys.has(k) && raised.length === 0 && !evBlocked) continue;
        seenLaKeys.add(k);

        eventIds.push(id);
        allEvents.push({
          id,
          event: observed,
          group: 'lookalike',
          scenarioId: l.id,
          isWorkdayLookalike: false,
          dailyWeight: 0,
          ruleAlerted: raised.length > 0 || evBlocked,
          ruleNoticed: isNoticed(evBlocked, evNotify),
          ruleBlocked: evBlocked,
          ruleNotify: evNotify,
          ruleIds: [...new Set(raised.map((d) => d.match.ruleId))],
          appSends: labelKey(observed) !== undefined,
        });
      }

      const firing = [...new Set(scenarioRaised.map((d) => d.match.ruleId))];
      const scNotify = notifyOf(e, scenarioRaised);
      lookalikes.push({
        id: l.id,
        name: l.name,
        group: 'lookalike',
        unseen: evs.length === 0,
        eventIds,
        ruleCaught: firing.length > 0 || blocked,
        ruleCaughtAny: firing.length > 0 || blocked,
        ruleNoticed: isNoticed(blocked, scNotify),
        ruleBlocked: blocked,
        ruleNotify: scNotify,
        ruleIds: firing,
      });
    }
  }

  // Warm a detection engine over the 7-day learning week so baseline rules behave
  // realistically when scoring benign workday events (no unfair cold-start alerts).
  const workdayStores = memoryStores();
  seedLists(workdayStores);
  const firstDay = split === 'heldout' ? 14 : 0;
  const warmEngine = makeEngine(workdayStores, START + (firstDay + LEARNING_DAYS) * DAY);
  const trackers: Record<Profile, ReturnType<typeof agentTracker>> = {
    developer: agentTracker(),
    everyday: agentTracker(),
  };
  for (let day = firstDay; day < firstDay + LEARNING_DAYS; day++) {
    for (const profile of ['developer', 'everyday'] as const) {
      for (const w of workday(profile, START + day * DAY, r)) {
        if (w.event.kind === 'agent.tool_request') continue;
        const evs = telemetry === 'ideal' ? [w.event] : throughSensors(w.event);
        for (const ev of evs) evaluateInline(warmEngine, trackers[profile], ev);
      }
    }
  }

  // Count true pre-dedup daily occurrences per stratum across 14 measured days (2 profiles).
  const stratumTotalCount = new Map<string, number>();
  const seen = new Set<string>();
  const pool: Array<Omit<CorpusEvent, 'dailyWeight'> & { stratumKey: string }> = [];
  for (let day = firstDay + LEARNING_DAYS; day < firstDay + LEARNING_DAYS + MEASURED_DAYS; day++) {
    for (const profile of ['developer', 'everyday'] as const) {
      for (const w of workday(profile, START + day * DAY, r)) {
        if (w.event.kind === 'agent.tool_request') continue;
        const evs = telemetry === 'ideal' ? [w.event] : throughSensors(w.event);
        for (const ev of evs) {
          const id = nextId('wd');
          const tagged = { ...ev, id };
          const t0 = performance.now();
          const { event: observed, detections } = evaluateInline(
            warmEngine,
            trackers[profile],
            tagged,
          );
          const evalDelta = performance.now() - t0;
          const scenarioId = w.lookalike ?? observed.kind;
          const appSends = labelKey(observed) !== undefined;
          const stratumKey = `${scenarioId}:${appSends}`;
          stratumTotalCount.set(stratumKey, (stratumTotalCount.get(stratumKey) ?? 0) + 1);

          const key = genericKey(observed);
          if (seen.has(key)) continue;
          seen.add(key);
          const raised = detections.filter(
            (d) => d.alert && (d.mode === 'alert' || d.mode === 'block'),
          );
          const evBlocked =
            raised.some((d) => d.mode === 'block' && d.execute.length > 0) ||
            (observed.kind === 'santa.decision' && observed.decision === 'block');
          const evNotify = notifyOf(warmEngine, raised);
          pool.push({
            id,
            event: observed,
            group: 'workday',
            scenarioId,
            isWorkdayLookalike: w.lookalike !== undefined,
            stratumKey,
            ruleAlerted: raised.length > 0 || evBlocked,
            ruleNoticed: isNoticed(evBlocked, evNotify),
            ruleBlocked: evBlocked,
            ruleNotify: evNotify,
            ruleIds: [...new Set(raised.map((d) => d.match.ruleId))],
            appSends,
          });
          // Only add rule eval time for unique candidate events.
          void evalDelta;
        }
      }
    }
  }

  // Stratified sampling across workday kinds + appSends (same balance as labels.ts).
  const groups = new Map<
    string,
    Array<Omit<CorpusEvent, 'dailyWeight'> & { stratumKey: string }>
  >();
  for (const c of pool) {
    const g = groups.get(c.stratumKey) ?? [];
    g.push(c);
    groups.set(c.stratumKey, g);
  }
  const picked: Array<Omit<CorpusEvent, 'dailyWeight'> & { stratumKey: string }> = [];
  while (picked.length < wantBenign && [...groups.values()].some((g) => g.length > 0)) {
    for (const g of groups.values()) {
      const c = g.splice(r.int(0, Math.max(0, g.length - 1)), 1)[0];
      if (c && picked.length < wantBenign) picked.push(c);
    }
  }

  // Compute each sampled workday event's true daily weight = (stratum events/day) / (sampled from stratum).
  const sampledPerStratum = new Map<string, number>();
  for (const p of picked)
    sampledPerStratum.set(p.stratumKey, (sampledPerStratum.get(p.stratumKey) ?? 0) + 1);
  const profileDays = MEASURED_DAYS * 2; // developer + everyday averaged per single Mac-day
  const benign: CorpusEvent[] = picked.map(({ stratumKey, ...rest }) => {
    const totalInStratum = stratumTotalCount.get(stratumKey) ?? 1;
    const sampled = sampledPerStratum.get(stratumKey) ?? 1;
    return { ...rest, dailyWeight: totalInStratum / profileDays / sampled };
  });

  // Measure pure rule-evaluation latency on the sampled benign events as well.
  const benchTimerStores = memoryStores();
  seedLists(benchTimerStores);
  const benchTimerEngine = makeEngine(benchTimerStores, at - DAY);
  const benchTracker = agentTracker();
  const tBenign0 = performance.now();
  for (const b of benign) evaluateInline(benchTimerEngine, benchTracker, b.event);
  rulesEvalMs += performance.now() - tBenign0;

  allEvents.push(...benign);
  // Uniform deterministic shuffle so attacks and benign events are interleaved across batches.
  for (let i = allEvents.length - 1; i > 0; i--) {
    const j = r.int(0, i);
    [allEvents[i], allEvents[j]] = [allEvents[j]!, allEvents[i]!];
  }

  const rulesDailyWorkload =
    opts.measureFullWorkload === false
      ? {
          developerAlertsPerDay: 0,
          developerPopupsPerDay: 0,
          developerBlocksPerDay: 0,
          developerEventsPerDay: 0,
          everydayAlertsPerDay: 0,
          everydayPopupsPerDay: 0,
          everydayBlocksPerDay: 0,
          everydayEventsPerDay: 0,
        }
      : measureRulesDailyWorkload(telemetry);

  const routineWorkdayEvents = benign.filter((b) => !b.isWorkdayLookalike).length;
  const hardWorkdayLookalikeEvents = benign.filter((b) => b.isWorkdayLookalike).length;
  const unmatchedEvents = allEvents.filter((e) => !e.ruleAlerted).length;
  const deployableUnmatchedEvents = allEvents.filter((e) => !e.ruleAlerted && e.appSends).length;

  return {
    split,
    telemetry,
    scenarios,
    lookalikes,
    events: allEvents,
    rulesEvalMs: Number(rulesEvalMs.toFixed(2)),
    rulesDailyWorkload,
    counts: {
      attackScenarios: scenarios.length,
      visibleAttackScenarios: scenarios.filter((s) => !s.unseen).length,
      lookalikeScenarios: lookalikes.length,
      visibleLookalikeScenarios: lookalikes.filter((l) => !l.unseen).length,
      attackEvents: allEvents.filter((e) => e.group === 'attack').length,
      lookalikeEvents: allEvents.filter((e) => e.group === 'lookalike').length,
      workdayEvents: benign.length,
      routineWorkdayEvents,
      hardWorkdayLookalikeEvents,
      totalEvents: allEvents.length,
      unmatchedEvents,
      deployableUnmatchedEvents,
    },
  };
}

function measureRulesDailyWorkload(telemetry: Telemetry): RulesDailyWorkloadBaseline {
  const dev = runWorkload('developer', telemetry, { days: LEARNING_DAYS + MEASURED_DAYS });
  const ev = runWorkload('everyday', telemetry, { days: LEARNING_DAYS + MEASURED_DAYS });
  return {
    developerAlertsPerDay: Number(dev.perDay.alerts.toFixed(3)),
    developerPopupsPerDay: Number(dev.perDay.popups.toFixed(3)),
    developerBlocksPerDay: Number(dev.perDay.blocks.toFixed(3)),
    developerEventsPerDay: Math.round(dev.eventsPerDay),
    everydayAlertsPerDay: Number(ev.perDay.alerts.toFixed(3)),
    everydayPopupsPerDay: Number(ev.perDay.popups.toFixed(3)),
    everydayBlocksPerDay: Number(ev.perDay.blocks.toFixed(3)),
    everydayEventsPerDay: Math.round(ev.eventsPerDay),
  };
}

export interface ConfidenceInterval {
  readonly rate: number;
  readonly lo95: number;
  readonly hi95: number;
}

/** Wilson 95% binomial confidence interval for k successes out of n trials. */
export function wilson95(k: number, n: number): ConfidenceInterval | null {
  if (n <= 0) return null;
  const z = 1.959963984540054;
  const p = k / n;
  const denom = 1 + (z * z) / n;
  const center = (p + (z * z) / (2 * n)) / denom;
  const half = (z * Math.sqrt((p * (1 - p) + (z * z) / (4 * n)) / n)) / denom;
  return {
    rate: Number(p.toFixed(4)),
    lo95: Number(Math.max(0, center - half).toFixed(4)),
    hi95: Number(Math.min(1, center + half).toFixed(4)),
  };
}

/** Exact two-sided McNemar p-value given discordant pair counts (b = A only, c = B only). */
export function mcnemarExactP(b: number, c: number): number {
  const n = b + c;
  if (n === 0) return 1;
  const k = Math.min(b, c);
  // Sum binomial probabilities P(X <= k) for X ~ Binomial(n, 0.5) using log-factorials for exactness.
  let sum = 0;
  let comb = 1;
  const scale = Math.pow(0.5, n);
  for (let i = 0; i <= k; i++) {
    if (i > 0) comb = (comb * (n - i + 1)) / i;
    sum += comb * scale;
  }
  return Number(Math.min(1, 2 * sum).toFixed(4));
}

export interface OperatingPointMetrics {
  readonly attackScenariosCaught: number;
  readonly attackScenariosTotal: number;
  readonly attackScenariosVisible: number;
  readonly scenarioRecallAll: number;
  readonly scenarioRecallVisible: number;
  readonly scenarioRecallVisibleCi95: ConfidenceInterval | null;
  /** Share of scenarios missed by hand-written rules that this arm catches. */
  readonly missedByRulesCaught: number;
  readonly missedByRulesTotal: number;
  readonly missedByRulesVisible: number;
  readonly lookalikesFalseAlerted: number;
  readonly lookalikesTotal: number;
  readonly lookalikesVisible: number;
  readonly lookalikeFprAll: number | null;
  readonly lookalikeFprVisible: number | null;
  readonly lookalikeFprVisibleCi95: ConfidenceInterval | null;
  /** Combined stratified 180-event workday sample (44-51% rare hard look-alikes). */
  readonly stratifiedWorkdayFalseFlagged: number;
  readonly stratifiedWorkdayTotal: number;
  readonly stratifiedWorkdayFpr: number;
  /** Routine workday events only (`w.lookalike === undefined`). */
  readonly routineWorkdayFalseFlagged: number;
  readonly routineWorkdayTotal: number;
  readonly routineWorkdayFpr: number;
  /** Hard synthetic workday look-alikes only (`w.lookalike !== undefined`). */
  readonly hardWorkdayFalseFlagged: number;
  readonly hardWorkdayTotal: number;
  readonly hardWorkdayFpr: number;
  /**
   * Frequency-weighted estimated false flags/alerts per Mac-day across the
   * 14-day developer+everyday workload (total events/day, and appSends-filtered).
   */
  readonly estFalseFlagsPerDayAll: number;
  readonly estFalseFlagsPerDayAppFiltered: number;
  readonly attackEventsFlagged: number;
  readonly attackEventsTotal: number;
  readonly eventRecall: number;
  /** Scenario indices caught (anonymous 0-based index into `corpus.scenarios`; safe for held-out). */
  readonly caughtScenarioIndices: readonly number[];
  /** Scenario ids caught (populated ONLY on `train` split to enforce held-out hygiene). */
  readonly caughtScenarioIds?: readonly string[];
}

export interface JevThresholdPoint {
  readonly threshold: number;
  readonly requireSuspiciousLabel: boolean;
  readonly attackScenariosCaught: number;
  readonly attackScenariosVisible: number;
  readonly lookalikesFalseAlerted: number;
  readonly lookalikesVisible: number;
  readonly routineWorkdayFpr: number;
  readonly hardWorkdayFpr: number;
  readonly estFalseFlagsPerDayAppFiltered: number;
}

export interface ArmSummary {
  readonly arm: string;
  readonly label: string;
  /** 'measured' for direct runs, 'composition' for post-hoc rules+AI union on the shared run. */
  readonly executionMode: 'measured' | 'composition';
  readonly labelledEvents: number;
  readonly totalEvents: number;
  readonly batches: number;
  readonly failedBatches: number;
  readonly medianBatchMs: number;
  readonly totalWallSeconds: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly costUsd: number;
  readonly costPer1kEventsUsd: number;
  readonly escalatedEvents?: number;
  readonly escalationRate?: number;
  /** Continuous calibrated AUROC (only meaningful for continuous-score Jev; null for discrete/mixed arms). */
  readonly continuousAuroc: number | null;
  /** Broad tier: any AI flag (`unusual|suspicious`) or any hand-rule alert (incl. silent). */
  readonly flagged: OperatingPointMetrics;
  /** High-alert tier: AI `suspicious`, or hand-rule user-visible (`popup|badge|block`). */
  readonly suspicious: OperatingPointMetrics;
  /** Production Vigil `worth-a-look` tier (`label === 'suspicious' && score >= 0.6`), for Jev arms. */
  readonly worthALook?: OperatingPointMetrics;
  /** Calibration threshold sweep for Jev alone. */
  readonly thresholdSweep?: readonly JevThresholdPoint[];
}

export function median(xs: readonly number[]): number {
  if (xs.length === 0) return 0;
  const sorted = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

/** Exact Mann-Whitney U / AUROC with tie handling (0.5 credit per tie). */
export function computeAuroc(
  scored: ReadonlyArray<{ readonly positive: boolean; readonly score: number }>,
): number | null {
  const pos = scored.filter((x) => x.positive).map((x) => x.score);
  const neg = scored.filter((x) => !x.positive).map((x) => x.score);
  if (pos.length === 0 || neg.length === 0) return null;
  let wins = 0;
  for (const p of pos) {
    for (const n of neg) {
      if (p > n) wins += 1;
      else if (p === n) wins += 0.5;
    }
  }
  return Number((wins / (pos.length * neg.length)).toFixed(4));
}

/** Evaluates a boolean event-decision predicate across scenarios, look-alikes, and workday events. */
export function scorePredicate(
  corpus: FourArmCorpus,
  isPositive: (ev: CorpusEvent) => boolean,
): OperatingPointMetrics {
  const hitEventIds = new Set(corpus.events.filter(isPositive).map((e) => e.id));

  const caughtEntries = corpus.scenarios
    .map((s, idx) => ({ s, idx }))
    .filter(({ s }) => s.eventIds.some((id) => hitEventIds.has(id)));
  const visibleAttacks = corpus.scenarios.filter((s) => !s.unseen);
  const missedByRules = corpus.scenarios.filter((s) => !s.ruleCaughtAny);
  const missedVisible = missedByRules.filter((s) => !s.unseen);
  const missedCaught = missedByRules.filter((s) => s.eventIds.some((id) => hitEventIds.has(id)));

  const visibleLookalikes = corpus.lookalikes.filter((l) => !l.unseen);
  const falseLookalikes = corpus.lookalikes.filter((l) =>
    l.eventIds.some((id) => hitEventIds.has(id)),
  );

  const attackEvents = corpus.events.filter((e) => e.group === 'attack');
  const workdayEvents = corpus.events.filter((e) => e.group === 'workday');
  const routineEvents = workdayEvents.filter((e) => !e.isWorkdayLookalike);
  const hardWorkdayEvents = workdayEvents.filter((e) => e.isWorkdayLookalike);

  const tpEv = attackEvents.filter((e) => hitEventIds.has(e.id)).length;
  const fpWorkday = workdayEvents.filter((e) => hitEventIds.has(e.id)).length;
  const fpRoutine = routineEvents.filter((e) => hitEventIds.has(e.id)).length;
  const fpHard = hardWorkdayEvents.filter((e) => hitEventIds.has(e.id)).length;

  const estFalseFlagsPerDayAll = workdayEvents
    .filter((e) => hitEventIds.has(e.id))
    .reduce((sum, e) => sum + e.dailyWeight, 0);
  const estFalseFlagsPerDayAppFiltered = workdayEvents
    .filter((e) => e.appSends && hitEventIds.has(e.id))
    .reduce((sum, e) => sum + e.dailyWeight, 0);

  return {
    attackScenariosCaught: caughtEntries.length,
    attackScenariosTotal: corpus.scenarios.length,
    attackScenariosVisible: visibleAttacks.length,
    scenarioRecallAll: corpus.scenarios.length
      ? Number((caughtEntries.length / corpus.scenarios.length).toFixed(4))
      : 0,
    scenarioRecallVisible: visibleAttacks.length
      ? Number((caughtEntries.length / visibleAttacks.length).toFixed(4))
      : 0,
    scenarioRecallVisibleCi95: wilson95(caughtEntries.length, visibleAttacks.length),
    missedByRulesCaught: missedCaught.length,
    missedByRulesTotal: missedByRules.length,
    missedByRulesVisible: missedVisible.length,
    lookalikesFalseAlerted: falseLookalikes.length,
    lookalikesTotal: corpus.lookalikes.length,
    lookalikesVisible: visibleLookalikes.length,
    lookalikeFprAll: corpus.lookalikes.length
      ? Number((falseLookalikes.length / corpus.lookalikes.length).toFixed(4))
      : null,
    lookalikeFprVisible: visibleLookalikes.length
      ? Number((falseLookalikes.length / visibleLookalikes.length).toFixed(4))
      : null,
    lookalikeFprVisibleCi95: wilson95(falseLookalikes.length, visibleLookalikes.length),
    stratifiedWorkdayFalseFlagged: fpWorkday,
    stratifiedWorkdayTotal: workdayEvents.length,
    stratifiedWorkdayFpr: workdayEvents.length
      ? Number((fpWorkday / workdayEvents.length).toFixed(4))
      : 0,
    routineWorkdayFalseFlagged: fpRoutine,
    routineWorkdayTotal: routineEvents.length,
    routineWorkdayFpr: routineEvents.length
      ? Number((fpRoutine / routineEvents.length).toFixed(4))
      : 0,
    hardWorkdayFalseFlagged: fpHard,
    hardWorkdayTotal: hardWorkdayEvents.length,
    hardWorkdayFpr: hardWorkdayEvents.length
      ? Number((fpHard / hardWorkdayEvents.length).toFixed(4))
      : 0,
    estFalseFlagsPerDayAll: Number(estFalseFlagsPerDayAll.toFixed(1)),
    estFalseFlagsPerDayAppFiltered: Number(estFalseFlagsPerDayAppFiltered.toFixed(1)),
    attackEventsFlagged: tpEv,
    attackEventsTotal: attackEvents.length,
    eventRecall: attackEvents.length ? Number((tpEv / attackEvents.length).toFixed(4)) : 0,
    caughtScenarioIndices: caughtEntries.map(({ idx }) => idx),
    ...(corpus.split === 'train' ? { caughtScenarioIds: caughtEntries.map(({ s }) => s.id) } : {}),
  };
}

/** Deterministic hand-written rules summary on the corpus (microseconds, $0). */
export function scoreRulesArm(corpus: FourArmCorpus): ArmSummary {
  const anyAlert = scorePredicate(corpus, (e) => e.ruleAlerted);
  const noticed = scorePredicate(corpus, (e) => e.ruleNoticed);
  return {
    arm: 'rules',
    label: 'Hand-written rules alone',
    executionMode: 'measured',
    labelledEvents: corpus.events.length,
    totalEvents: corpus.events.length,
    batches: 0,
    failedBatches: 0,
    medianBatchMs: 0,
    totalWallSeconds: Number((corpus.rulesEvalMs / 1000).toFixed(4)),
    inputTokens: 0,
    outputTokens: 0,
    costUsd: 0,
    costPer1kEventsUsd: 0,
    continuousAuroc: null,
    flagged: anyAlert,
    suspicious: noticed,
  };
}

/** Scores an AI arm's labels map on the corpus (standalone, deployable stacked, or post-hoc union). */
export function scoreAiArm(opts: {
  arm: string;
  label: string;
  executionMode: 'measured' | 'composition';
  corpus: FourArmCorpus;
  labels: ReadonlyMap<string, LabelledEvent>;
  batchMs: readonly number[];
  failedBatches: number;
  totalWallSeconds: number;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  eventsSentToAi: number;
  isHybrid: boolean;
  escalatedEvents?: number;
  stackOnRules?: boolean;
  /** When true, AI labels only apply to events the desktop app's `labelKey` filter forwards. */
  requireAppFilter?: boolean;
  includeWorthALook?: boolean;
  includeContinuousAuroc?: boolean;
  includeThresholdSweep?: boolean;
}): ArmSummary {
  const { corpus, labels, stackOnRules = false, requireAppFilter = false } = opts;
  const aiEligible = (e: CorpusEvent) => !requireAppFilter || e.appSends;

  const flagged = scorePredicate(corpus, (e) => {
    if (stackOnRules && e.ruleAlerted) return true;
    if (!aiEligible(e)) return false;
    const l = labels.get(e.id);
    return l !== undefined && l.label !== 'benign';
  });
  // High-alert operating point: rules noticed (`popup|badge|block`, NOT silent) + AI `suspicious`.
  const suspicious = scorePredicate(corpus, (e) => {
    if (stackOnRules && e.ruleNoticed) return true;
    if (!aiEligible(e)) return false;
    const l = labels.get(e.id);
    return l !== undefined && l.label === 'suspicious';
  });
  // Exact production Vigil `worth-a-look` predicate (`label === 'suspicious' && score >= 0.6`).
  const worthALook = opts.includeWorthALook
    ? scorePredicate(corpus, (e) => {
        if (stackOnRules && e.ruleNoticed) return true;
        if (!aiEligible(e)) return false;
        const l = labels.get(e.id);
        return l !== undefined && l.label === 'suspicious' && l.score >= 0.6;
      })
    : undefined;

  const thresholdSweep: JevThresholdPoint[] | undefined = opts.includeThresholdSweep
    ? ([0.4, 0.5, 0.6, 0.7, 0.8] as const).map((threshold) => {
        const m = scorePredicate(corpus, (e) => {
          if (!aiEligible(e)) return false;
          const l = labels.get(e.id);
          return l !== undefined && l.score >= threshold;
        });
        return {
          threshold,
          requireSuspiciousLabel: false,
          attackScenariosCaught: m.attackScenariosCaught,
          attackScenariosVisible: m.attackScenariosVisible,
          lookalikesFalseAlerted: m.lookalikesFalseAlerted,
          lookalikesVisible: m.lookalikesVisible,
          routineWorkdayFpr: m.routineWorkdayFpr,
          hardWorkdayFpr: m.hardWorkdayFpr,
          estFalseFlagsPerDayAppFiltered: m.estFalseFlagsPerDayAppFiltered,
        };
      })
    : undefined;

  const continuousAuroc = opts.includeContinuousAuroc
    ? computeAuroc(
        corpus.events
          .filter((e) => aiEligible(e) && labels.has(e.id))
          .map((e) => ({ positive: e.group === 'attack', score: labels.get(e.id)!.score })),
      )
    : null;

  const labelledEvents = corpus.events.filter((e) => aiEligible(e) && labels.has(e.id)).length;
  const escalatedCount = opts.isHybrid ? (opts.escalatedEvents ?? 0) : undefined;

  return {
    arm: opts.arm,
    label: opts.label,
    executionMode: opts.executionMode,
    labelledEvents: stackOnRules ? corpus.events.length : labelledEvents,
    totalEvents: corpus.events.length,
    batches: opts.batchMs.length,
    failedBatches: opts.failedBatches,
    medianBatchMs: Math.round(median(opts.batchMs)),
    totalWallSeconds: Number(opts.totalWallSeconds.toFixed(2)),
    inputTokens: opts.inputTokens,
    outputTokens: opts.outputTokens,
    costUsd: Number(opts.costUsd.toFixed(6)),
    costPer1kEventsUsd:
      opts.eventsSentToAi > 0
        ? Number(((opts.costUsd / opts.eventsSentToAi) * 1000).toFixed(4))
        : 0,
    ...(escalatedCount !== undefined
      ? {
          escalatedEvents: escalatedCount,
          escalationRate:
            opts.eventsSentToAi > 0 ? Number((escalatedCount / opts.eventsSentToAi).toFixed(4)) : 0,
        }
      : {}),
    continuousAuroc,
    flagged,
    suspicious,
    ...(worthALook ? { worthALook } : {}),
    ...(thresholdSweep ? { thresholdSweep } : {}),
  };
}

/**
 * Overlap counts (plus scenario IDs ONLY on `train` split to strictly uphold
 * `heldout.ts` no-leakage discipline) and exact paired McNemar tests.
 */
export function overlapAndSignificance(
  corpus: FourArmCorpus,
  caughtByArm: Readonly<Record<string, ReadonlySet<number>>>,
) {
  const visible = corpus.scenarios.map((s, idx) => ({ s, idx })).filter(({ s }) => !s.unseen);
  const rules = caughtByArm['rules'] ?? new Set<number>();
  const llm = caughtByArm['llm'] ?? new Set<number>();
  const jev = caughtByArm['jev'] ?? new Set<number>();
  const jevLlm = caughtByArm['jev_llm'] ?? new Set<number>();

  const pick = (fn: (idx: number) => boolean) => visible.filter(({ idx }) => fn(idx));
  const field = (items: typeof visible) =>
    corpus.split === 'train'
      ? { count: items.length, ids: items.map(({ s }) => s.id) }
      : { count: items.length };

  const pairTest = (aName: string, bName: string) => {
    const a = caughtByArm[aName] ?? new Set<number>();
    const b = caughtByArm[bName] ?? new Set<number>();
    const aOnly = visible.filter(({ idx }) => a.has(idx) && !b.has(idx)).length;
    const bOnly = visible.filter(({ idx }) => b.has(idx) && !a.has(idx)).length;
    return { aOnly, bOnly, exactMcNemarP: mcnemarExactP(aOnly, bOnly) };
  };

  return {
    visibleTotal: visible.length,
    unseenBySensorsCount: corpus.scenarios.filter((s) => s.unseen).length,
    rulesOnly: field(pick((i) => rules.has(i) && !llm.has(i) && !jev.has(i))),
    llmOnlyAmongAi: field(pick((i) => llm.has(i) && !jev.has(i))),
    jevOnlyAmongAi: field(pick((i) => jev.has(i) && !llm.has(i))),
    bothJevAndLlm: field(pick((i) => jev.has(i) && llm.has(i))),
    caughtByJevLlmMissedByRules: field(pick((i) => jevLlm.has(i) && !rules.has(i))),
    caughtByLlmMissedByRules: field(pick((i) => llm.has(i) && !rules.has(i))),
    caughtByJevMissedByRules: field(pick((i) => jev.has(i) && !rules.has(i))),
    missedByAll: field(pick((i) => !rules.has(i) && !llm.has(i) && !jev.has(i) && !jevLlm.has(i))),
    mcnemar: {
      jevVsRules: pairTest('jev', 'rules'),
      llmVsRules: pairTest('llm', 'rules'),
      jevLlmVsRules: pairTest('jev_llm', 'rules'),
      jevVsLlm: pairTest('jev', 'llm'),
      jevLlmVsJev: pairTest('jev_llm', 'jev'),
      jevLlmVsLlm: pairTest('jev_llm', 'llm'),
      ...(caughtByArm['sonnet'] ? { sonnetVsRules: pairTest('sonnet', 'rules') } : {}),
      ...(caughtByArm['sonnet'] ? { sonnetVsJev: pairTest('sonnet', 'jev') } : {}),
      ...(caughtByArm['jev_sonnet'] && caughtByArm['sonnet']
        ? { jevSonnetVsSonnet: pairTest('jev_sonnet', 'sonnet') }
        : {}),
    },
  };
}
