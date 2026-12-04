import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import {
  newId,
  type AgentTag,
  type AgentToolRequestEvent,
  type PreflightReply,
  type PreflightRequest,
  type Rule,
  type RuleMode,
  type SensorEvent,
  type UserDecision,
} from '@vigil/core';
import {
  AgentRegistry,
  BLOCKED_EXCLUSION,
  AgentTracker,
  DEFAULT_FEEDS,
  DetectionEngine,
  FeedImporter,
  Feedback,
  USER_BLOCKED_HASHES,
  RuleEditor,
  RulePipeline,
  RuleReviewer,
  builtinRulesFor,
  admitSavedRules,
  decide,
  mergeRules,
  sqliteStores,
  toolRequestEvent,
  type DecisionResult,
  type UndoBlockResult,
  type BlockTarget,
  type Detection,
  type DetectionRule,
  type EventHistory,
  type FeedImporterOptions,
  type AnalyzeRunner,
  type CheckOptions,
  type FeedStatus,
  type FlaggedEvent,
  type JevRuleTriage,
  type Proposal,
  type PsRow,
  type ReviewState,
  type RuleException,
  type RuleMatchSample,
  type SqliteDetectionStores,
  type TrackerOptions,
} from '@vigil/detection';
import { appBlockingRules, fastPathRules, isAppOnlyField } from '@vigil/detection/fastpath';
import { userOrigin } from '@vigil/detection/user';
import type { EventOutcome } from '../shared/ipc.js';
import type { AlertService } from './alerts.js';
import type { EventBodyRow, Store } from './db/store.js';
import type { HelperRuleSet } from './helper.js';
import type { HelperSelf } from './self-path.js';
import { noteSlowRule } from './slow-rule.js';

const KEY_REVIEW = 'detection.review';

const DAY = 24 * 60 * 60 * 1000;
/** "First seen" rules only record for this long after install: everything is new at first. */
export const LEARNING_DAYS = 7;
/** How often to check whether a threat feed is due. Each feed has its own interval. */
export const FEED_CHECK_MS = 30 * 60 * 1000;

/**
 * What became of a rule change on the helper's copy. `declined`: it loosened
 * the rules and the user cancelled the password. `failed`: the helper refused
 * it for another reason. Either way the change was not made here either.
 * `unavailable`: the helper isn't connected or didn't answer; the change is
 * made here and the helper gets it on the next sync.
 */
export type HelperSyncOutcome = 'applied' | 'declined' | 'failed' | 'unavailable';

/** A checked mode change: done (with the override it replaced) or refused in this mode. */
export type QuietOutcome =
  { ok: true; prior: RuleMode | null; token: string } | { ok: false; mode: RuleMode };
export type UndoQuietOutcome = { ok: true } | { ok: false; mode: RuleMode };

/**
 * How to send the helper its rules. `hold`: let the next password dialog ask
 * for it, and call `onHeld` once it waits on that. `byUser`: the user just
 * made this change, so ask even if they declined the same rules before.
 * `set`: send this set instead of the rules in force (a change not yet made
 * here). `settle`: called with the outcome before the next sync starts, so the
 * change lands here before anything else reads the rules. `onError`: the
 * helper's reason when it refuses (`failed`).
 */
export interface HelperSyncOptions {
  hold?: boolean;
  onHeld?: () => void;
  byUser?: boolean;
  set?: HelperRuleSet;
  settle?: (outcome: HelperSyncOutcome) => void;
  onError?: (reason: string) => void;
}

/** A user change and what the helper made of it; `reason` is the helper's, when it refused. */
export interface ChangeResult<T> {
  value: T;
  helper: HelperSyncOutcome;
  reason?: string;
}

/** True when the helper turned a change down, so the app left everything as it was. */
export function notApplied(helper: HelperSyncOutcome): boolean {
  return helper === 'declined' || helper === 'failed';
}

/** Sends the helper the current rules. */
export type HelperSync = (opts?: HelperSyncOptions) => Promise<HelperSyncOutcome>;

/** Everything a user change can touch that the helper's copy follows. */
interface Snapshot {
  rules: Map<string, DetectionRule>;
  modes: Map<string, RuleMode | undefined>;
  saved: Map<string, DetectionRule>;
  exceptions: RuleException[];
  proposals: Map<string, Proposal>;
}

export interface DetectorOptions {
  /** When Vigil was first installed on this Mac. */
  installedAt: number;
  /** Vigil's own executable, which the safety floor never touches. */
  selfPaths: string[];
  /** What the helper is told instead, when it differs (an AppImage's mount changes every launch). */
  helperSelf?: HelperSelf;
  feeds?: FeedImporterOptions;
  now?: () => number;
  /** Vigil's own pid: its process tree is tagged `vigil-self` (its AI helpers). */
  selfPid?: number;
  /** What the agent service hears from the process tracker. */
  agentHooks?: Pick<TrackerOptions, 'onSession' | 'onMiss' | 'onCandidate'>;
  /** Which built-in rule pack to load; defaults to this machine's platform. */
  platform?: string;
}

/** What the pre-flight hook gets back, and what is recorded after it has its answer. */
export interface PreflightResult {
  reply: PreflightReply;
  event: AgentToolRequestEvent;
  detections: Detection[];
}

/**
 * Runs every sensor event through the deterministic engine, then stores it
 * with what the rules made of it, raises alerts, runs block-mode responses
 * and records shadow matches. No AI anywhere on this path.
 */
export class Detector {
  readonly engine: DetectionEngine;
  readonly stores: SqliteDetectionStores;
  readonly feedback: Feedback;
  readonly feeds: FeedImporter;
  /** The user's rule editor (Rules screen and "exclude" on alerts). */
  readonly editor: RuleEditor;
  /** AI proposals: checked, replayed on 14 days, then waiting for the user. */
  readonly pipeline: RulePipeline;
  /** The watched AI agents: the catalogue merged with the user's own. Changes need a UserOrigin. */
  readonly registry: AgentRegistry;
  /** Which processes run under a watched agent; tags events before rules see them. */
  readonly tracker: AgentTracker;
  private reviewer: RuleReviewer | undefined;
  private checkedByKind = new Map<string, number>();
  private readonly now: () => number;
  /** What is Vigil's own, as the helper's safety floor sees it. */
  private readonly helperSelf: HelperSelf;
  /** Set by the app: sends the helper its copy after rules, modes or exceptions change. */
  syncHelper: HelperSync | undefined;
  /** User changes one at a time, so one waiting on the password can't mix with another. */
  private changing: Promise<unknown> = Promise.resolve();
  /** The last quiet of each rule: what undoing it puts back, and the state it left. */
  private readonly quieted = new Map<
    string,
    { token: string; stamp: string; prior: RuleMode | null }
  >();

  constructor(
    private readonly db: DatabaseSync,
    private readonly store: Store,
    private readonly alerts: AlertService,
    private readonly ingest: (e: SensorEvent, outcome: EventOutcome) => void,
    opts: DetectorOptions,
  ) {
    this.now = opts.now ?? Date.now;
    this.helperSelf = opts.helperSelf ?? { paths: opts.selfPaths, images: [], hashes: [] };
    // Detection keeps its state in det_* tables in the same database. Replay
    // history reads the app's own event table rather than keeping a second copy.
    this.stores = { ...sqliteStores(db), history: appHistory(store) };
    this.registry = new AgentRegistry(this.stores.agents);
    this.tracker = new AgentTracker({
      matcher: () => this.registry.matcher(),
      ...(opts.selfPid ? { self: { pid: opts.selfPid, path: process.execPath } } : {}),
      ...opts.agentHooks,
    });
    // An agent added, edited or switched off changes the tags of what is running now.
    this.registry.onChange(() => this.tracker.retag());
    const builtins = builtinRulesFor(opts.platform ?? process.platform);
    // A saved rule keeps running as it did before. One whose regex the
    // linear-time engine can't run keeps that regex on the usual engine, as an
    // older pattern (legacyRules); one that no longer compiles at all is left
    // out, rather than keeping every rule from loading.
    const { rules: saved, dropped } = admitSavedRules(this.stores.rules.list());
    for (const d of dropped) console.error(`[detection] saved rule left out: ${d.error}`);
    this.engine = new DetectionEngine(mergeRules(builtins, saved), this.stores, {
      learningUntil: opts.installedAt + LEARNING_DAYS * DAY,
      safety: { selfPaths: opts.selfPaths },
      recordHistory: false,
      holdsLegacy: true,
      // The rule stays on; the user hears of it once, quietly, and Rules flags it.
      onSlowRule: (rule, ms, e) => {
        noteSlowRule(this.alerts, rule, ms, e).catch((err: unknown) =>
          console.error('[detection] could not note a slow rule:', err),
        );
      },
    });
    this.feedback = new Feedback(this.engine, undefined, this.now);
    this.feeds = new FeedImporter(DEFAULT_FEEDS, this.stores.lists, this.stores.feeds, {
      now: this.now,
      ...opts.feeds,
    });
    this.editor = new RuleEditor(this.engine, builtins, this.stores.rules, this.stores.history, {
      now: this.now,
    });
    this.pipeline = new RulePipeline(this.engine, this.stores.history, this.stores.proposals, {
      now: this.now,
      repository: this.stores.rules,
      labelOf: (eventId) => this.store.getEventLabel(eventId),
    });
    this.recount();
  }

  /**
   * Turn on the daily rule review. `runner` gives the signed-in AI, or
   * undefined when none is set up. The scheduler calls `reviewRules` often;
   * the reviewer decides when a run is due.
   */
  attachReviewer(
    runner: () => AnalyzeRunner | undefined,
    isBusy?: () => boolean,
    jevTriage?: () => JevRuleTriage | undefined,
  ): void {
    this.reviewer = new RuleReviewer(
      runner,
      {
        engine: this.engine,
        pipeline: this.pipeline,
        history: this.stores.history,
        flagged: (from, to) => this.flagged(from, to),
        ruleMatchSamples: (from, to, ruleIds) => this.ruleMatchSamples(from, to, ruleIds),
        ...(jevTriage
          ? {
              jevTriage: {
                scoreGapCandidates: async (items) => jevTriage()?.scoreGapCandidates?.(items),
                scoreRuleNoise: async (samples) => jevTriage()?.scoreRuleNoise?.(samples),
                reviewProposal: async (proposal) => jevTriage()?.reviewProposal?.(proposal),
              },
            }
          : {}),
        now: this.now,
      },
      {
        get: () => this.store.getSetting(KEY_REVIEW, ReviewStateSchema, {}) as ReviewState,
        put: (s) => this.store.setSetting(KEY_REVIEW, s),
      },
      {
        countEvents: (from, to) => this.countEvents(from, to),
        hasUrgentJevLead: (since) => this.hasUrgentJevLead(since),
        ...(isBusy ? { isBusy } : {}),
        now: this.now,
      },
    );
  }

  async reviewRules(opts: { force?: boolean } = {}) {
    if (!this.reviewer) return { ran: false as const, reason: 'no_runner' as const };
    const out = await this.reviewer.maybeRun(opts);
    return out;
  }

  reviewStatus(): (ReviewState & { nextDueAt: number; running: boolean }) | undefined {
    return this.reviewer?.status();
  }

  /** Number of pending rule suggestions awaiting the user's review (read-only). */
  pendingSuggestionsCount(): number {
    return this.stores.proposals.list().filter((p) => p.status === 'awaiting_review').length;
  }

  /** Number of unmatched events Jev flagged (unusual/suspicious) since `since`. */
  jevLeadsCount(since: number): number {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS n FROM events
         WHERE label IS NOT NULL AND ts >= ? AND matched = 0
           AND json_extract(label, '$.by') = 'jev'
           AND json_extract(label, '$.label') IN ('unusual', 'suspicious')`,
      )
      .get(since) as { n: number };
    return Number(row.n);
  }

  /** True when Jev caught a high-confidence unmatched suspicious event since `since`. */
  private hasUrgentJevLead(since: number): boolean {
    const row = this.db
      .prepare(
        `SELECT 1 AS hit FROM events
         WHERE label IS NOT NULL AND ts >= ? AND matched = 0
           AND json_extract(label, '$.by') = 'jev'
           AND json_extract(label, '$.label') = 'suspicious'
           AND COALESCE(json_extract(label, '$.score'), 0) >= 0.7
           AND COALESCE(json_extract(label, '$.confidence'), 0.7) >= 0.65
         LIMIT 1`,
      )
      .get(since) as { hit: number } | undefined;
    return row !== undefined;
  }

  /**
   * The user approves an AI proposal. New rules go live in alert mode unless
   * they choose. If it loosens a blocking rule and the user cancels the
   * password, nothing changes (`declined`).
   */
  approveProposal(id: string, mode?: RuleMode): Promise<HelperSyncOutcome> {
    return this.acceptProposal(id, mode).then((r) => r.helper);
  }

  /** approveProposal, with the helper's reason when it refused. */
  acceptProposal(id: string, mode?: RuleMode): Promise<ChangeResult<void>> {
    return this.change(
      () => {
        this.pipeline.approve(id, userOrigin('rules-screen'), mode ? { mode } : {});
      },
      {},
      // Again once the password is in: it must still be waiting and still pass.
      () => this.pipeline.commitProblem(id),
    );
  }

  rejectProposal(id: string, note?: string): void {
    this.pipeline.reject(id, userOrigin('rules-screen'), note);
  }

  private countEvents(from: number, to: number): number {
    const r = this.db
      .prepare('SELECT COUNT(*) AS n FROM events WHERE ts >= ? AND ts <= ?')
      .get(from, to) as { n: number };
    return Number(r.n);
  }

  /** Events the classifier found unusual or suspicious that no rule matched. */
  private *flagged(from: number, to: number): Iterable<FlaggedEvent> {
    const rows = this.db
      .prepare(
        `SELECT body, args, label FROM events
         WHERE ts >= ? AND ts <= ? AND matched = 0 AND label IS NOT NULL
           AND json_extract(label, '$.label') IN ('unusual', 'suspicious')
         ORDER BY ts DESC LIMIT 2000`,
      )
      .iterate(from, to) as Iterable<EventBodyRow & { label: string }>;
    for (const r of rows) {
      const e = this.store.event(r);
      const l = JSON.parse(r.label) as {
        label: 'unusual' | 'suspicious';
        by?: 'jev' | 'model';
        tier?: 'jev' | 'cloud' | 'local';
        score?: number;
        confidence?: number;
        probabilities?: { suspicious?: number };
        reason?: string;
      };
      const by: FlaggedEvent['by'] =
        l.tier ?? (l.by === 'jev' ? 'jev' : l.score === 0 ? 'local' : l.by);
      const f: FlaggedEvent = { kind: e.kind, subject: flaggedSubject(e), label: l.label };
      if (by) f.by = by;
      if (typeof l.score === 'number') f.score = l.score;
      if (typeof l.probabilities?.suspicious === 'number')
        f.pSuspicious = l.probabilities.suspicious;
      if (typeof l.confidence === 'number') f.confidence = l.confidence;
      if (l.reason) f.reason = l.reason;
      const args = 'process' in e ? e.process?.args : undefined;
      if (args?.length) f.commandLine = args.join(' ');
      yield f;
    }
  }

  /**
   * Recent matched events for eligible alert/shadow rules (bounded, deduplicated),
   * used by Jev to detect noisy rules proactively before alert fatigue sets in.
   */
  private ruleMatchSamples(
    from: number,
    to: number,
    ruleIds: readonly string[],
  ): RuleMatchSample[] {
    if (ruleIds.length === 0) return [];
    const want = new Set(ruleIds);
    const rows = this.db
      .prepare(
        `SELECT body, args, outcome FROM events
         WHERE matched = 1 AND ts >= ? AND ts <= ?
         ORDER BY ts DESC LIMIT 400`,
      )
      .all(from, to) as Array<EventBodyRow & { outcome: string | null }>;
    const perRule = new Map<string, number>();
    const seenLine = new Set<string>();
    const samples: RuleMatchSample[] = [];
    for (const r of rows) {
      if (!r.outcome) continue;
      const parsed = JSON.parse(r.outcome) as {
        matches?: Array<{ ruleId: string; ruleName: string }>;
      };
      const match = parsed.matches?.find((m) => want.has(m.ruleId));
      if (!match) continue;
      const count = perRule.get(match.ruleId) ?? 0;
      if (count >= 3) continue;
      const e = this.store.event(r);
      const proc = 'process' in e ? e.process : undefined;
      const line = proc
        ? `${e.kind} ${proc.path}${proc.signing ? ` [${proc.signing}]` : ''}${proc.args?.length ? ` args=${proc.args.slice(1, 5).join(' ')}` : ''}`
        : `${e.kind} ${flaggedSubject(e)}`;
      const dedupeKey = `${match.ruleId}|${line}`;
      if (seenLine.has(dedupeKey)) continue;
      seenLine.add(dedupeKey);
      perRule.set(match.ruleId, count + 1);
      samples.push({ ruleId: match.ruleId, ruleName: match.ruleName, line });
      if (samples.length >= 12) break;
    }
    return samples;
  }

  /**
   * The inline path for one event. The tracker tags it with its agent first,
   * so rules see `process.agent`; then microseconds of rule work, then
   * storage and alerts.
   */
  async handle(event: SensorEvent): Promise<void> {
    const tagged = this.tracker.observe(event);
    const detections = this.engine.evaluate(tagged);
    this.ingest(tagged, this.outcome(tagged.kind, detections));
    for (const d of detections) await this.apply(d);
  }

  /**
   * An agent's hook asks about one tool call. Synchronous and side-effect
   * free: the tracker only says which agent session asked (attribution), and
   * `engine.check` leaves no trace. Rules decide deny, ask or nothing; never allow.
   */
  preflight(req: PreflightRequest, opts?: CheckOptions): PreflightResult {
    const ts = this.now();
    const found = req.ppid !== undefined ? this.tracker.lookup(req.ppid) : undefined;
    const event = toolRequestEvent(req, {
      id: newId(ts),
      ts,
      ...(found?.tag ? { tag: found.tag } : {}),
    });
    const detections = this.engine.check(event, opts);
    const reply = decide(detections, (id) => this.engine.getRule(id)?.name ?? id);
    return { reply, event, detections };
  }

  /** The agent session a running process belongs to, if the tracker knows it. */
  agentOf(pid: number): AgentTag | undefined {
    return this.tracker.lookup(pid)?.tag;
  }

  /**
   * Store a tool request after its answer went out, with a rule match per
   * detection. Nothing runs: tool-request rules have no actions, and this
   * never goes through `apply`. `alerted` are rules whose match an alert
   * already recorded (the agent service raises those itself).
   */
  recordToolRequest(
    event: AgentToolRequestEvent,
    detections: Detection[],
    alerted: ReadonlySet<string> = new Set(),
  ): void {
    this.ingest(event, this.outcome(event.kind, detections));
    for (const d of detections) {
      if (!alerted.has(d.match.ruleId)) this.store.insertRuleMatch({ ...d.match, mode: d.mode });
    }
  }

  /** Take before reading `ps`, and pass to seedProcesses: launches seen meanwhile are newer. */
  processMark(): number {
    return this.tracker.mark();
  }

  /** Processes `ps` listed (those running before Vigil, or missed): the tracker learns them. */
  seedProcesses(rows: PsRow[], since?: number): void {
    this.tracker.seed(rows, since);
  }

  private outcome(kind: SensorEvent['kind'], detections: Detection[]): EventOutcome {
    return {
      checked: this.checkedByKind.get(kind) ?? 0,
      matches: detections.map((d) => ({
        ruleId: d.match.ruleId,
        ruleName: this.engine.getRule(d.match.ruleId)?.name ?? d.match.ruleId,
        mode: d.mode,
      })),
    };
  }

  private async apply(d: Detection): Promise<void> {
    const rule = this.engine.getRule(d.match.ruleId);
    if (!rule) return;
    if (d.alert && (d.mode === 'alert' || d.mode === 'block')) {
      const alert = await this.alerts.raise({
        rule: { ...coreRule(rule), mode: d.mode },
        events: [d.event],
        actions: d.mode === 'block' ? d.execute : d.propose,
        title: d.alert.title,
        summary: d.alert.summary,
        ...(d.alert.subject ? { subject: d.alert.subject } : {}),
      });
      // A folded repeat keeps the first detection here; its own events and match are stored.
      if (alert.repeats?.count !== undefined && alert.repeats.count > 1) return;
      this.store.saveAlertDetection(alert.id, d);
      return;
    }
    // Shadow, or a repeat inside the rule's dedupe window.
    this.store.insertRuleMatch({ ...d.match, mode: d.mode });
    if (d.mode === 'block') {
      // Containment still runs on a repeat; only the alert is deduplicated.
      for (const action of d.execute) {
        await this.alerts.run('rule', action, { ruleId: rule.id, reason: rule.name });
      }
    }
  }

  /**
   * Teach the engine from the user's verdict on an alert: exceptions, the
   * user-blocked list, and demotion of rules that keep being wrong. Returns
   * the Santa rule to add when the user confirmed it as malicious.
   */
  async learn(
    alertId: string,
    decision: UserDecision,
    opts: Omit<HelperSyncOptions, 'byUser'> = {},
  ): Promise<DecisionResult & { suggested?: boolean; helper?: HelperSyncOutcome }> {
    const d = this.store.getAlertDetection(alertId) as Detection | undefined;
    if (!d) return {};
    const { value, helper } = await this.change(() => {
      const result = this.feedback.recordDecision(d, decision, userOrigin('alert'));
      // A program just confirmed malicious: no waiting suggestion may hide it.
      if (decision.verdict === 'malicious') this.pipeline.withdrawAffected();
      // A rule that keeps being wrong is only suggested for a quieter mode; the
      // user approves it in Rules like any other suggested change.
      const suggested = result.suggestDemotion
        ? this.pipeline.suggestDemotion(result.suggestDemotion, [alertId])
        : undefined;
      return { ...result, suggested: suggested?.ok === true };
    }, opts);
    return { ...value, helper };
  }

  /** What a "malicious" verdict on this alert would block; learn() blocks the same thing. */
  verdictBlockTarget(alertId: string): BlockTarget | undefined {
    const d = this.store.getAlertDetection(alertId) as Detection | undefined;
    return d && this.feedback.blockTarget(d);
  }

  /**
   * Take back the user's "malicious" verdict on an alert: the program leaves
   * the user-blocked list, and the Santa rule the verdict added is returned
   * for the caller to remove. The list is a block the helper also runs, so the
   * change goes to the helper like any other; refused there, the entry is put
   * back and the program stays blocked.
   */
  async unlearn(
    alertId: string,
    opts: Omit<HelperSyncOptions, 'byUser'> = {},
  ): Promise<UndoBlockResult & { helper?: HelperSyncOutcome }> {
    const d = this.store.getAlertDetection(alertId) as Detection | undefined;
    if (!d) return {};
    const { value, helper } = await this.change(
      () => this.feedback.undoBlock(d, userOrigin('alert')),
      opts,
    );
    // Lists are not in the change's snapshot, so a refused change does not roll them back.
    if (value.unlisted && notApplied(helper)) {
      this.stores.lists.add(USER_BLOCKED_HASHES, value.unlisted, {
        source: 'user',
        updatedAt: this.now(),
      });
      return { helper };
    }
    return { ...value, helper };
  }

  /** One rule the engine runs, with the mode it actually applies (the user's choice included). */
  rule(id: string): Rule | undefined {
    const r = this.engine.getRule(id);
    return r ? { ...coreRule(r), mode: this.engine.modeOf(r) } : undefined;
  }

  /** Every rule the engine runs, with the mode it actually applies. */
  rules(): Array<{ rule: Rule; mode: RuleMode; learningUntil?: number }> {
    const now = this.now();
    return this.engine.listRules().map(({ effectiveMode, ...r }) => {
      const learningUntil = this.engine.learningEnds(r.id, now);
      return {
        rule: coreRule(r as DetectionRule),
        mode: effectiveMode,
        ...(learningUntil !== undefined ? { learningUntil } : {}),
      };
    });
  }

  /**
   * The blocking rules the helper can run on its own (fastPathRules), with
   * the user's exceptions, Vigil's own paths and the lists the rules look up.
   * The helper runs them on the sensor stream and hands Santa the ones it can
   * stop before launch; this engine keeps running all of them either way.
   */
  helperRules(): HelperRuleSet {
    const exceptions = this.stores.exceptions.all();
    // The helper can't honour an exception on a field only the app fills in
    // (an agent's tag), so it would block what the app lets through.
    const needApp = new Set(
      exceptions
        .filter((x) => Object.keys(x.match).some((f) => isAppOnlyField(f)))
        .map((x) => x.ruleId),
    );
    const all = this.engine.listRules();
    const { rules, lists } = fastPathRules(all.filter((r) => !needApp.has(r.id)));
    // The helper runs an older pattern only for a rule it already had; it
    // skips one it did not, and this engine keeps blocking with it.
    const legacy = new Set(this.engine.legacyRules());
    return {
      rules,
      appRules: appBlockingRules(
        all,
        rules.map((r) => r.id),
      ),
      exceptions,
      ...(rules.some((r) => legacy.has(r.id))
        ? { legacy: rules.filter((r) => legacy.has(r.id)).map((r) => r.id) }
        : {}),
      selfPaths: this.helperSelf.paths,
      selfImages: this.helperSelf.images,
      selfHashes: this.helperSelf.hashes,
      lists: Object.fromEntries(lists.map((l) => [l, this.stores.lists.entries(l)])),
    };
  }

  /**
   * The sha256 of the programs inside Vigil's AppImage, hashed after
   * start-up: no rule here or in the helper may block one of them.
   */
  setSelfHashes(hashes: readonly string[]): void {
    this.helperSelf.hashes = [...hashes];
    this.engine.setSelfHashes(hashes);
  }

  /**
   * Take `entry` off one of the user's own block lists here. Only once the
   * helper has taken it off (In force, with the password): dropped here
   * first, the next sync would leave it to retire there for a week. False
   * when it wasn't on the list.
   */
  dropUserBlock(list: string, entry: string): boolean {
    const lists = this.stores.lists;
    const value = entry.toLowerCase();
    if (!list.startsWith('user_blocked_') || !lists.has(list, value)) return false;
    lists.replace(
      list,
      lists.entries(list).filter((e) => e !== value),
      { source: 'user', updatedAt: this.now() },
    );
    return true;
  }

  /** The user's own block lists here, entry by entry. */
  userBlocks(): { list: string; entry: string }[] {
    return this.stores.lists
      .names()
      .filter((n) => n.startsWith('user_blocked_'))
      .flatMap((list) => this.stores.lists.entries(list).map((entry) => ({ list, entry })));
  }

  hasRule(id: string): boolean {
    return this.engine.getRule(id) !== undefined;
  }

  /** Saved rules with an older pattern that runs as before, without the time limit. */
  legacyRules(): ReadonlySet<string> {
    return new Set(this.engine.legacyRules());
  }

  /** Rules that went over their matching budget since they were last loaded, for review. */
  slowRules(): ReadonlySet<string> {
    return new Set(this.engine.slowRules());
  }

  /**
   * From the Rules screen, so the actor is the user. Turning a blocking rule
   * down needs the password; if the user cancels, the mode stays (`declined`).
   */
  setMode(id: string, mode: RuleMode): Promise<HelperSyncOutcome> {
    return this.changeMode(id, mode).then((r) => r.helper);
  }

  /** setMode, with the helper's reason when it refused. */
  changeMode(id: string, mode: RuleMode): Promise<ChangeResult<void>> {
    return this.change(() => this.feedback.setMode(id, mode, userOrigin('rules-screen')));
  }

  /**
   * A change from the rule editor (save, exclusions, exceptions, revert,
   * delete), made only once the helper takes it.
   */
  userChange<T>(fn: () => T): Promise<ChangeResult<T>> {
    return this.change(fn);
  }

  /**
   * "Only log this rule" from an alert: Alert to Shadow, checked against the
   * mode in force when the change applies (after any change still waiting on
   * the password), not the one the screen showed. Any other mode is refused
   * unchanged, so this never turns a blocking rule down. On success it gives
   * the override the rule had before (null: none) and a token for `undoQuiet`,
   * which keeps that override here rather than taking it back from the screen.
   */
  async quiet(id: string): Promise<ChangeResult<QuietOutcome>> {
    let done: { token: string; prior: RuleMode | null } | undefined;
    return this.change(
      (): QuietOutcome => {
        const rule = this.engine.getRule(id);
        if (!rule) throw new Error(`No rule ${id}`);
        const mode = this.engine.modeOf(rule);
        if (mode !== 'alert') return { ok: false, mode };
        const prior = this.engine.modeOverride(id) ?? null;
        this.feedback.setMode(id, 'shadow', userOrigin('alert'));
        // Bound to this rule and this one quiet, so it undoes nothing else.
        done = { token: `${id}:${randomUUID()}`, prior };
        return { ok: true, prior, token: done.token };
      },
      {},
      undefined,
      // Stamped once the change is in force: holding it back for the
      // helper's answer counts as changes to the rule too.
      () => {
        if (done) this.quieted.set(id, { ...done, stamp: this.stamp(id) });
      },
    );
  }

  /**
   * Undo `quiet`: put back exactly the override it replaced, or none. Only
   * while nothing about the rule has changed since, not even a change and
   * back or a new version: otherwise refused, so it can't overwrite (or
   * weaken) a newer choice.
   */
  async undoQuiet(id: string, token: string): Promise<ChangeResult<UndoQuietOutcome>> {
    return this.change((): UndoQuietOutcome => {
      const rule = this.engine.getRule(id);
      if (!rule) throw new Error(`No rule ${id}`);
      const done = this.quieted.get(id);
      if (!done || done.token !== token || done.stamp !== this.stamp(id)) {
        return { ok: false, mode: this.engine.modeOf(rule) };
      }
      this.quieted.delete(id);
      if (done.prior === null) this.feedback.clearMode(id, userOrigin('alert'));
      else this.feedback.setMode(id, done.prior, userOrigin('alert'));
      return { ok: true };
    });
  }

  /** Which state of a rule a quiet left: its revision in the engine and its version. */
  private stamp(id: string): string {
    return `${this.engine.revision(id)}:${this.engine.getRule(id)?.version ?? 'gone'}`;
  }

  /**
   * Make a user change only once the helper takes it. The change is worked
   * out, the helper is sent the rules as they would be, and the app goes on
   * running the rules as they were until it answers. A change that loosens
   * the helper's rules, or a blocking rule only the app runs, needs the admin
   * password there; if the user cancels or the helper refuses, nothing
   * changes, so the app never runs a rule as off or excepted while the helper
   * still blocks with it. Changes go one at a time, in order.
   *
   * Once the helper says yes, every check runs again before anything is made
   * (`recheck`, plus the ones every change gets): the threat lists may have
   * changed while the password dialog was open. Only what the change itself
   * touched is then made, so nothing else that happened meanwhile (a
   * suggestion withdrawn, say) is undone.
   */
  private change<T>(
    fn: () => T,
    opts: HelperSyncOptions = {},
    recheck?: () => string | undefined,
    committed?: () => void,
  ): Promise<ChangeResult<T>> {
    const run = async (): Promise<ChangeResult<T>> => {
      const before = this.snapshot();
      // A change refused outright (a proposal that no longer passes its checks) throws here.
      const value = fn();
      if (!this.syncHelper) {
        // No helper link at all (tests, or a platform without the helper):
        // the app is the only thing enforcing, so there is nobody to ask.
        this.recount(false);
        committed?.();
        return { value, helper: 'unavailable' };
      }
      const after = this.snapshot();
      const set = this.helperRules();
      const hashes = namedHashes(before, after);
      const blockedAtStart = new Set(hashes.filter((h) => this.pipeline.isBlockedHash(h)));
      this.applyDelta(after, before);
      this.recount(false);
      let outcome: HelperSyncOutcome | undefined;
      let reason: string | undefined;
      const settle = (helper: HelperSyncOutcome) => {
        if (outcome) return;
        outcome = helper;
        if (notApplied(helper)) return;
        const problem =
          recheck?.() ??
          this.commitConflict(before, after) ??
          (hashes.some((h) => !blockedAtStart.has(h) && this.pipeline.isBlockedHash(h))
            ? BLOCKED_EXCLUSION
            : undefined);
        if (problem) {
          outcome = 'failed';
          reason = problem;
          // The helper may already have the change: send it the rules in force again.
          void this.syncHelper?.();
          return;
        }
        // `unavailable` is made too: with the helper not installed or not
        // connected (known before anything is sent) there is no password to
        // ask for and the app is what enforces; the helper gets the change
        // when it connects, and asks then.
        this.applyDelta(before, after);
        this.recount(false);
        committed?.();
      };
      const helper = await this.syncHelper({
        ...opts,
        byUser: true,
        set,
        settle,
        onError: (r) => (reason = r),
      });
      settle(helper);
      const final = outcome ?? helper;
      return reason === undefined ? { value, helper: final } : { value, helper: final, reason };
    };
    const done = this.changing.then(run);
    this.changing = done.catch(() => undefined);
    return done;
  }

  /** A suggestion the change touched that something else changed while it waited. */
  private commitConflict(before: Snapshot, after: Snapshot): string | undefined {
    const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
    for (const [id, p] of after.proposals) {
      const was = before.proposals.get(id);
      if (same(was, p)) continue;
      if (!same(this.stores.proposals.get(id), was))
        return 'The suggestion changed while waiting for your password.';
    }
    return undefined;
  }

  private snapshot(): Snapshot {
    const rules = new Map(this.engine.allRules().map((r) => [r.id, structuredClone(r)]));
    return {
      rules,
      modes: new Map([...rules.keys()].map((id) => [id, this.stores.ruleState.get(id)?.mode])),
      saved: new Map(this.stores.rules.list().map((r) => [r.id, structuredClone(r)])),
      exceptions: this.stores.exceptions.all().map((e) => structuredClone(e)),
      proposals: new Map(this.stores.proposals.list().map((p) => [p.id, structuredClone(p)])),
    };
  }

  /** Make what changed from `from` to `to`, and only that. */
  private applyDelta(from: Snapshot, to: Snapshot): void {
    const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
    const ids = <V>(a: Map<string, V>, b: Map<string, V>) => new Set([...a.keys(), ...b.keys()]);
    for (const id of ids(from.rules, to.rules)) {
      const r = to.rules.get(id);
      if (same(from.rules.get(id), r)) continue;
      if (r) this.engine.upsertRule(r);
      else this.engine.removeRule(id);
    }
    // Through the engine, so its revision counts each step as a change.
    for (const id of ids(from.modes, to.modes)) {
      const mode = to.modes.get(id);
      if (from.modes.get(id) === mode) continue;
      if (mode === undefined) this.engine._clearMode(id);
      else this.engine._setMode(id, mode);
    }
    const ts = this.now();
    for (const id of ids(from.saved, to.saved)) {
      const r = to.saved.get(id);
      if (same(from.saved.get(id), r)) continue;
      if (r) this.stores.rules.save(r, ts);
      else this.stores.rules.remove(id);
    }
    const had = new Map(from.exceptions.map((e) => [e.id, e]));
    const has = new Map(to.exceptions.map((e) => [e.id, e]));
    for (const id of had.keys()) if (!has.has(id)) this.stores.exceptions.remove(id);
    for (const [id, e] of has) if (!had.has(id)) this.stores.exceptions.add(e);
    for (const [id, p] of to.proposals)
      if (!same(from.proposals.get(id), p)) this.stores.proposals.put(p);
  }

  /**
   * Fetch the threat feeds that are due. Suggested rule changes that would
   * now hide a program a feed lists as bad are withdrawn.
   */
  async refreshFeeds(opts: { force?: boolean } = {}): ReturnType<FeedImporter['run']> {
    const results = await this.feeds.run(opts);
    this.pipeline.withdrawAffected();
    return results;
  }

  feedStatus(): FeedStatus[] {
    return this.feeds.status();
  }

  /** How many active rules look at each kind of event, for the feed. Then the helper's copy follows. */
  private recount(sync = true): void {
    const counts = new Map<string, number>();
    for (const r of this.engine.listRules()) {
      if (r.effectiveMode === 'disabled') continue;
      for (const k of r.eventKinds) counts.set(k, (counts.get(k) ?? 0) + 1);
    }
    this.checkedByKind = counts;
    if (sync) void this.syncHelper?.();
  }
}

/** A detection rule as the core Rule the app stores and shows. */
export function coreRule(r: DetectionRule): Rule {
  const { santa: _santa, ...rule } = r as DetectionRule & { santa?: unknown };
  return rule as Rule;
}

const ReviewStateSchema = z
  .object({
    lastRunAt: z.number(),
    lastOkAt: z.number(),
    lastError: z.string(),
    lastSummary: z.string(),
    lastProvider: z.string(),
    lastQueued: z.number(),
    lastRefused: z.number(),
  })
  .partial();

/** What a classifier label is about, in a form the review can group by. */
function flaggedSubject(e: SensorEvent): string {
  const prog = 'process' in e && e.process ? e.process.path : undefined;
  switch (e.kind) {
    case 'network.connection':
      return `${prog ?? 'unknown'} -> ${e.remoteHost ?? e.remoteAddress}`;
    case 'persistence':
    case 'file':
      return e.path;
    default:
      return prog ?? e.kind;
  }
}

function appHistory(store: Store): EventHistory {
  return {
    // core.ingest already stores every event.
    append: () => {},
    range: (from, to) => store.eventsBetween(from, to),
    // The app prunes its own events.
    prune: () => 0,
  };
}

/**
 * The program hashes a change newly names in an exclusion or exception, so
 * the change can be refused if one is blocked while it waits for the password.
 */
function namedHashes(before: Snapshot, after: Snapshot): string[] {
  const out = new Set<string>();
  const walk = (v: unknown): void => {
    if (Array.isArray(v)) return v.forEach(walk);
    if (!v || typeof v !== 'object') return;
    const o = v as Record<string, unknown>;
    if (o.field === 'process.sha256')
      for (const x of Array.isArray(o.value) ? o.value : [o.value])
        if (typeof x === 'string') out.add(x.toLowerCase());
    Object.values(o).forEach(walk);
  };
  for (const [id, r] of after.rules) {
    const old = new Set((before.rules.get(id)?.exclusions ?? []).map((x) => JSON.stringify(x)));
    walk(r.exclusions.filter((x) => !old.has(JSON.stringify(x))));
  }
  const had = new Set(before.exceptions.map((e) => e.id));
  for (const e of after.exceptions) {
    if (had.has(e.id)) continue;
    const h = (e.match as Record<string, unknown>)['process.sha256'];
    if (typeof h === 'string') out.add(h.toLowerCase());
  }
  return [...out];
}
