import { cpus, totalmem } from 'node:os';
import type { ProcessRef, SensorEvent } from '@vigil/core';
import { z } from 'zod';
import type { JevAnswer, JevClient } from './providers/jev.js';
import { redactField } from './redact.js';
import { LOCAL_PROVIDERS, MONTHLY_CAP_HELD } from './types.js';
import type { AiRunner } from './runner.js';

/** A busy Mac still gets one local labelling batch this often. */
export const DEFAULT_MAX_BUSY_WAIT_MS = 30 * 60_000;

/** A runner's reasons for a run that reached no AI. */
const NOT_RUN = new Set(['no_provider', 'quota']);

/**
 * Small local models known to run on a CPU, most preferred first. Vigil tries
 * these before any other model the user installed, and never downloads one.
 */
export const CLASSIFIER_MODELS = {
  /** For Macs with less than 16 GB of memory, whose budget is 0.6 GB (docs/performance.md). */
  small: ['gemma3:270m', 'gemma3:1b', 'llama3.2:1b', 'qwen2.5:0.5b', 'qwen3:0.6b'],
  /** For everything else. */
  regular: [
    'llama3.2:1b',
    'gemma3:1b',
    'llama3.2:3b',
    'qwen2.5:1.5b',
    'qwen3:1.7b',
    'qwen2.5:0.5b',
  ],
} as const;

const GB = 1024 ** 3;

/** Below this, the list leaves out models that keep much memory resident. */
const SMALL_BELOW = 16 * GB;

/** A model as Ollama lists it. */
export interface LocalModel {
  readonly name: string;
  readonly size?: number;
  readonly details?: { readonly family?: string };
  /** Set by Ollama on a cloud model, including a local name copied from one. */
  readonly remote_host?: string;
  readonly remote_model?: string;
}

/**
 * Whether a model can write text on this computer. An embedding or reranking
 * model can't write (bert is their family), and a cloud model (a `-cloud`
 * name, or one Ollama lists with a remote host) runs on Ollama's servers, so
 * it can't be used where nothing may leave this computer.
 */
export function isLocalWriter(m: LocalModel): boolean {
  return (
    !/embed|rerank|minilm|paraphrase|(^|[/:-])(bge|e5)\b/i.test(m.name) &&
    !/(^|[-:])cloud\b/i.test(m.name) &&
    !m.remote_host &&
    !m.remote_model &&
    !/bert/i.test(m.details?.family ?? '')
  );
}

/** The largest model labelling takes unasked: it runs in the background, so it has to stay light. */
const largestAutomatic = (memoryBytes: number) => memoryBytes / 4;

/** The model setup suggests pulling on this Mac. */
export function recommendedClassifierModel(memoryBytes: number = totalmem()): string {
  return memoryBytes < SMALL_BELOW ? CLASSIFIER_MODELS.small[0] : CLASSIFIER_MODELS.regular[0];
}

/**
 * A known small model the user has installed, otherwise the smallest local
 * model that fits this computer's memory, or nothing. A bigger one still works
 * when the user chooses it in settings ({@link classifierModelChoice}).
 */
export function pickClassifierModel(
  installed: readonly LocalModel[],
  memoryBytes: number = totalmem(),
): string | undefined {
  const local = installed.filter(isLocalWriter);
  const names = new Set(local.flatMap((m) => [m.name, m.name.replace(/:latest$/, '')]));
  const list = memoryBytes < SMALL_BELOW ? CLASSIFIER_MODELS.small : CLASSIFIER_MODELS.regular;
  const known = list.find((m) => names.has(m));
  if (known) return known;
  return local
    .filter((m) => (m.size ?? 0) <= largestAutomatic(memoryBytes))
    .sort((a, b) => (a.size ?? Infinity) - (b.size ?? Infinity))[0]?.name;
}

/**
 * The model the event labeller will use, or nothing: the one set in
 * settings (`classifier.model`) when it's installed, otherwise
 * {@link pickClassifierModel}. createAi wires the labeller this way, and
 * setup's check calls this so the two can't disagree.
 */
export function classifierModelChoice(
  installed: readonly LocalModel[],
  override?: string,
  memoryBytes: number = totalmem(),
): string | undefined {
  if (override) {
    // A stored name is checked like an automatic pick: a `-cloud` model would label on Ollama's servers.
    const m = installed.find((m) => m.name === override || m.name === `${override}:latest`);
    return m && isLocalWriter(m) ? override : undefined;
  }
  return pickClassifierModel(installed, memoryBytes);
}

/** Ollama settings that keep a small model light: short context, half the cores, unloaded soon. */
export function classifierRuntime(cores: number = cpus().length) {
  return {
    numCtx: 4096,
    // The answer lists only flagged events, so it is short; this stops a loop early.
    numPredict: 256,
    numThread: Math.max(1, Math.floor(cores / 2)),
    keepAlive: '1m',
    // A thinking model would spend all 256 tokens on thoughts and never finish its JSON.
    think: false,
  } as const;
}

export type EventLabel = 'benign' | 'unusual' | 'suspicious';
export type LabelTier = 'jev' | 'cloud' | 'local';

export interface LabelledEvent {
  readonly eventId: string;
  readonly label: EventLabel;
  /** 0 to 1: how much a person should look at it. Orders the review list, nothing else. */
  readonly score: number;
  readonly reason: string;
  /** Which model labelled it: the local/cloud LLM or Jev. */
  readonly by: 'model' | 'jev';
  /** Calibrated tier: Jev (System One), cloud LLM (e.g. Haiku), or local Ollama hint. */
  readonly tier?: LabelTier;
  /** Calibrated class probabilities when Jev answered. */
  readonly probabilities?: Readonly<Record<EventLabel, number>>;
  /** Calibrated confidence (0-1) when Jev answered. */
  readonly confidence?: number;
  /** Model id that answered, when reported. */
  readonly model?: string;
  /** Provider call latency in milliseconds, when measured. */
  readonly durationMs?: number;
  /** True when Jev was uncertain or skipped this event and a cloud LLM escalated it. */
  readonly escalated?: boolean;
}

export type ClassifyResult =
  | {
      readonly ok: true;
      readonly labels: readonly LabelledEvent[];
      readonly deferred: readonly string[];
      /** Provider call latency in milliseconds for the batch, when measured. */
      readonly durationMs?: number;
      /** Model id that labelled the primary batch, when known. */
      readonly model?: string;
      /** Prompt log id of the primary call, when available (for notebooks/usage). */
      readonly logId?: string;
    }
  | {
      readonly ok: false;
      readonly reason: 'budget' | 'busy' | 'failed';
      readonly deferred: readonly string[];
      readonly detail?: string;
    };

const Output = z.strictObject({
  suspicious: z.array(z.string()),
  unusual: z.array(z.string()),
});

// Output tokens are nearly all of a small model's time on a CPU, and a small
// model writing prose runs long and breaks its JSON. So the answer is just two
// lists of short keys; everything not listed is benign.
/** What the labelling model is told. Exported for the benchmark, which compares variants. */
export const LABEL_INSTRUCTIONS = [
  "Each line in the data is one event from this Mac, starting with its key (e1, e2...). Vigil's rules did not match these events.",
  'Most are normal. Put the key of each event that looks like malware or an attacker in "suspicious"',
  '(hidden or unsigned programs in odd places, new login items, reading browser or keychain data,',
  'connections to strange hosts, listening ports), and the key of each event a careful person might',
  'want to glance at in "unusual". Leave both lists empty if nothing stands out.',
  // Small models follow an example far better than a description.
  'Example: for "e1 process started /usr/bin/git [apple] parent=/bin/zsh" and',
  '"e2 process started /private/tmp/.u/update [unsigned] parent=/bin/bash"',
  'the answer is {"suspicious":["e2"],"unusual":[]}.',
].join(' ');

const SCORE = { benign: 0, unusual: 0.5, suspicious: 0.9 } as const;

/**
 * Whether a Jev answer is uncertain enough to merit escalating just that event
 * to a slower cloud LLM (Claude Haiku) when one is configured. High-confidence
 * benign or high-confidence suspicious answers stay with Jev.
 */
export function isJevUncertain(a: JevAnswer): boolean {
  return (
    a.confidence < 0.55 ||
    (a.probabilities.suspicious >= 0.25 && a.probabilities.suspicious <= 0.65)
  );
}

function proc(p: ProcessRef | undefined): string {
  if (!p) return '';
  const signing = p.signing ? ` [${p.signing}]` : '';
  const parent = p.parentPath ? ` parent=${p.parentPath}` : '';
  return ` by ${p.path}${signing}${parent}`;
}

/** One short line per event: small models do better with little text. */
export function eventLine(e: SensorEvent): string {
  switch (e.kind) {
    case 'process.exec':
      return `process started ${e.process.path}${e.process.signing ? ` [${e.process.signing}]` : ''}${
        e.process.args?.length ? ` args=${e.process.args.slice(1, 6).join(' ')}` : ''
      }${e.process.parentPath ? ` parent=${e.process.parentPath}` : ''}${
        e.process.quarantine?.originUrl ? ` downloaded from ${e.process.quarantine.originUrl}` : ''
      }`;
    case 'process.exit':
      return `process exited ${e.process.path}`;
    case 'file':
      return `file ${e.op} ${e.path}${e.newPath ? ` -> ${e.newPath}` : ''}${proc(e.process)}`;
    case 'network.connection':
      return `${e.direction} ${e.protocol} ${e.remoteHost ?? e.remoteAddress}:${e.remotePort ?? ''}${proc(e.process)}`;
    case 'persistence':
      return `${e.mechanism} ${e.change} ${e.path}${e.program ? ` runs ${e.program}` : ''}${proc(e.process)}`;
    case 'santa.decision':
      return `santa ${e.decision} ${e.target} ${e.reason}${e.path ? ` ${e.path}` : ''}${proc(e.process)}`;
    case 'network.listen':
      return `listening ${e.protocol} port ${e.localPort}${proc(e.process)}`;
    case 'browser.extension':
      return `${e.browser} extension ${e.change} ${e.name ?? e.extensionId}${
        e.permissions?.length ? ` permissions=${e.permissions.slice(0, 8).join(',')}` : ''
      }`;
    case 'system.alert':
      return `macOS ${e.subtype}${e.path ? ` ${e.path}` : ''}${proc(e.process)}`;
    case 'agent.tool_request':
      // Redact before shortening: a cut can leave part of a secret that no longer looks like one.
      return `${e.agent.host} asked to run ${e.tool}${e.command ? ` ${redactField(e.command).slice(0, 300)}` : ''}${
        e.filePath ? ` on ${e.filePath}` : ''
      }${e.url ? ` ${e.url}` : ''}`;
  }
}

export interface EventClassifierOptions {
  /**
   * Optional runner tried before Jev (explicit override). Normally unset:
   * `createVigilAi` runs Jev first as System One and passes Claude Haiku as
   * `escalate` so Haiku only handles uncertain/missed events or Jev outages.
   */
  readonly first?: AiRunner;
  /**
   * Secondary cloud LLM (Claude Haiku on an API key). When Jev answers, only
   * events Jev was uncertain about or skipped are escalated here; when Jev
   * can't run (no key, over cap, error), it takes the whole batch before
   * falling back to `runner`.
   */
  readonly escalate?: AiRunner;
  /** A runner limited to where labelling may run (see `createVigilAi`). */
  readonly runner?: AiRunner;
  /**
   * Whether `runner` runs locally on this computer (Ollama). Local CPU and load
   * limits only gate local runs, never cloud Jev or cloud escalation.
   */
  readonly runnerIsLocal?: boolean;
  /**
   * TypeSafe's Jev, tried first as System One when set. If it can't answer (no
   * key, refused, over the monthly cap, down), `escalate` then `runner` take over.
   */
  readonly jev?: Pick<JevClient, 'label'>;
  /** False once spending on the user's keys this month reached the cap. */
  readonly jevAllowed?: () => Promise<boolean>;
  readonly maxEventsPerBatch: number;
  /** Most batches per hour wherever they run, local or cloud. */
  readonly maxBatchesPerHour: number;
  /**
   * CPU time the local model may use per hour, in seconds. Each local batch is
   * charged its wall time x `cpuThreads`, so a slow Mac does fewer batches.
   * Applies only to local runs, never cloud Jev or cloud escalation.
   */
  readonly maxCpuSecondsPerHour?: number;
  /** Threads the local model runs with (see `classifierRuntime`). */
  readonly cpuThreads?: number;
  /** The app says when the Mac is busy or on low battery; labelling then waits. */
  readonly isBusy?: () => boolean;
  /**
   * Longest local labelling waits on a busy Mac: after this, one batch goes
   * anyway (still inside the hourly budgets).
   */
  readonly maxBusyWaitMs?: number;
  /**
   * Why the Mac is busy, when it is. 'power' (battery, heat, sleep) holds all
   * labelling; 'load' (CPU busy) only holds local Ollama runs, never cloud Jev.
   */
  readonly busyReason?: () => 'power' | 'load' | undefined;
  /**
   * When a batch last went out, kept by the caller so a rebuilt classifier
   * doesn't restart the busy wait.
   */
  readonly clock?: { lastSentAt?: number };
  readonly deadlineMs?: number;
  readonly now?: () => number;
  /** A candidate prompt in place of LABEL_INSTRUCTIONS (benchmark only). */
  readonly instructions?: string;
}

/**
 * Labels events that Vigil's rules and baselines didn't already explain, so a
 * person reviews the odd ones first and the rule analysis has somewhere to
 * start. Advisory only: a label never blocks, releases or allows anything.
 */
export function createEventClassifier(options: EventClassifierOptions) {
  const now = options.now ?? Date.now;
  const sent: number[] = [];
  const cpu: Array<{ at: number; seconds: number }> = [];
  const maxBusyWaitMs = options.maxBusyWaitMs ?? DEFAULT_MAX_BUSY_WAIT_MS;
  /** When a local batch last went out, or when labelling started. */
  const clock = options.clock ?? {};
  clock.lastSentAt ??= now();
  const runnerIsLocal = options.runnerIsLocal ?? true;

  return {
    async classify(events: readonly SensorEvent[]): Promise<ClassifyResult> {
      const batch = events.slice(0, options.maxEventsPerBatch);
      const deferred = events.slice(options.maxEventsPerBatch).map((e) => e.id);
      if (batch.length === 0) return { ok: true, labels: [], deferred };
      const all = events.map((e) => e.id);
      const busy = options.busyReason
        ? options.busyReason()
        : options.isBusy?.()
          ? 'power'
          : undefined;
      // Power/thermal saving holds every background batch. Mere CPU load only
      // holds local Ollama runs (checked right before `runner` below), so cloud
      // Jev (0% local CPU) keeps working even during heavy local builds.
      if (busy === 'power') return { ok: false, reason: 'busy', deferred: all };
      const hourAgo = now() - 3_600_000;
      while (sent.length > 0 && sent[0]! < hourAgo) sent.shift();
      while (cpu.length > 0 && cpu[0]!.at < hourAgo) cpu.shift();
      if (sent.length >= options.maxBatchesPerHour)
        return { ok: false, reason: 'budget', deferred: all };

      const hasCloudPath = !!(options.first || options.jev || options.escalate || !runnerIsLocal);
      const localCpuSpent =
        options.maxCpuSecondsPerHour !== undefined &&
        cpu.reduce((sum, c) => sum + c.seconds, 0) >= options.maxCpuSecondsPerHour;
      const localLoadHeld = busy === 'load' && now() - clock.lastSentAt! < maxBusyWaitMs;
      // If there is no cloud path at all, apply local load/CPU gates right away.
      if (!hasCloudPath) {
        if (localLoadHeld) return { ok: false, reason: 'busy', deferred: all };
        if (localCpuSpent) return { ok: false, reason: 'budget', deferred: all };
      }

      // Count this batch against maxBatchesPerHour only once a provider call is
      // actually attempted, so early local-load/CPU holds never burn hourly slots.
      let batchCounted = false;
      const markSent = () => {
        if (!batchCounted) {
          batchCounted = true;
          sent.push(now());
        }
      };

      const ids = new Set(batch.map((e) => e.id));
      const labels = new Map<string, LabelledEvent>();
      let primaryDurationMs: number | undefined;
      let primaryModel: string | undefined;
      let primaryLogId: string | undefined;
      const done = () => {
        // Events a model skipped go back in the queue rather than counting as benign.
        const missed = batch.filter((e) => !labels.has(e.id)).map((e) => e.id);
        return {
          ok: true as const,
          labels: [...labels.values()],
          deferred: [...missed, ...deferred],
          ...(primaryDurationMs !== undefined ? { durationMs: primaryDurationMs } : {}),
          ...(primaryModel ? { model: primaryModel } : {}),
          ...(primaryLogId ? { logId: primaryLogId } : {}),
        };
      };

      /** One run on a runner over `subset`; labels land in `labels`, or failure detail returns. */
      const labelWith = async (
        runner: AiRunner,
        subset: readonly SensorEvent[],
        opts: { escalated?: boolean; preserveExisting?: boolean } = {},
      ): Promise<string | undefined> => {
        const subsetKeyOf = new Map(subset.map((e, i) => [`e${i + 1}`, e.id]));
        const subsetIds = new Set(subset.map((e) => e.id));
        const started = now();
        const result = await runner.run({
          purpose: 'classify',
          urgency: 'background',
          instructions: options.instructions ?? LABEL_INSTRUCTIONS,
          data: subset.map((e, i) => `e${i + 1} ${eventLine(e)}`),
          output: Output,
          deadlineMs: options.deadlineMs ?? 60_000,
        });
        const durationMs = Math.max(0, now() - started);
        if (result.ok || !NOT_RUN.has(result.reason)) markSent();
        // A cloud provider costs this Mac nothing; failed local runs used the CPU too.
        const wasLocal = !result.ok
          ? runner === options.runner && runnerIsLocal && !NOT_RUN.has(result.reason)
          : LOCAL_PROVIDERS.includes(result.provider);
        if (wasLocal) {
          cpu.push({ at: now(), seconds: (durationMs / 1000) * (options.cpuThreads ?? 1) });
          clock.lastSentAt = now();
        }
        if (!result.ok) return result.detail ?? result.reason;
        if (!opts.escalated) {
          primaryDurationMs = durationMs;
          primaryLogId = result.logId;
        }

        // A small local model flagged half the Apple binaries in a 20-event test,
        // so its labels are shown as hints and don't reorder the feed (score 0).
        const hintOnly = LOCAL_PROVIDERS.includes(result.provider);
        const tier: LabelTier = hintOnly ? 'local' : 'cloud';
        const seenInRun = new Set<string>();
        // Suspicious first, so a key in both lists keeps the stronger label.
        for (const label of ['suspicious', 'unusual'] as const)
          for (const key of result.value[label]) {
            const id = subsetKeyOf.get(key.trim());
            if (!id || seenInRun.has(id)) continue;
            seenInRun.add(id);
            const prev = labels.get(id);
            labels.set(id, {
              eventId: id,
              label,
              score: hintOnly ? 0 : SCORE[label],
              reason: hintOnly
                ? `Local model hint: ${label}`
                : opts.escalated
                  ? prev
                    ? `Cloud model confirmed ${label} after uncertain Jev read`
                    : `Cloud model rated ${label} after Jev skipped event`
                  : `Cloud model: ${label}`,
              by: 'model',
              tier,
              durationMs,
              ...(prev?.probabilities ? { probabilities: prev.probabilities } : {}),
              ...(prev?.confidence !== undefined ? { confidence: prev.confidence } : {}),
              ...(opts.escalated ? { escalated: true } : {}),
            });
          }
        for (const id of subsetIds) {
          if (seenInRun.has(id)) continue;
          const prev = labels.get(id);
          if (opts.preserveExisting && prev && prev.label === 'benign') continue;
          labels.set(id, {
            eventId: id,
            label: 'benign',
            score: 0,
            reason:
              opts.escalated && prev ? 'Cloud model confirmed benign after uncertain Jev read' : '',
            by: 'model',
            tier,
            durationMs,
            ...(prev?.probabilities ? { probabilities: prev.probabilities } : {}),
            ...(prev?.confidence !== undefined ? { confidence: prev.confidence } : {}),
            ...(opts.escalated ? { escalated: true } : {}),
          });
        }
        return undefined;
      };

      let detail: string | undefined;
      if (options.first) {
        detail = await labelWith(options.first, batch);
        if (detail === undefined) return done();
      }
      const jevAllowed = options.jev
        ? await (options.jevAllowed?.() ?? Promise.resolve(true))
        : false;
      if (options.jev && !jevAllowed) detail = MONTHLY_CAP_HELD;
      if (options.jev && jevAllowed) {
        markSent();
        const jev = await options.jev.label(batch.map((e) => ({ id: e.id, line: eventLine(e) })));
        if (jev.ok) {
          primaryDurationMs = jev.durationMs;
          primaryModel = jev.model;
          primaryLogId = jev.logId;
          const answered = new Map<string, JevAnswer>();
          for (const a of jev.answers) {
            if (!ids.has(a.id)) continue;
            answered.set(a.id, a);
            labels.set(a.id, fromJev(a, jev.model, jev.durationMs));
          }
          // Selective escalation: only events Jev skipped or was uncertain about go to Haiku.
          if (options.escalate) {
            const uncertain = batch.filter((e) => {
              const a = answered.get(e.id);
              return !a || isJevUncertain(a);
            });
            if (uncertain.length > 0) {
              await labelWith(options.escalate, uncertain, {
                escalated: true,
                preserveExisting: true,
              });
            }
          }
          return done();
        }
        detail = jev.detail;
      }
      // Jev couldn't run (or isn't configured): let the cloud escalation model take the full batch,
      // unless the shared API-key monthly cap already held Jev back.
      if (options.escalate && (!options.jev || jevAllowed)) {
        const escFailed = await labelWith(options.escalate, batch);
        if (escFailed === undefined) return done();
        detail ??= escFailed;
      }
      if (!options.runner)
        return { ok: false, reason: 'failed', deferred: all, detail: detail ?? 'No model set up.' };
      // Before falling back to a local Ollama model, enforce local load and CPU-time gates.
      if (runnerIsLocal) {
        if (localLoadHeld) return { ok: false, reason: 'busy', deferred: all };
        if (localCpuSpent) return { ok: false, reason: 'budget', deferred: all };
      }
      const failed = await labelWith(options.runner, batch);
      if (failed !== undefined)
        return {
          ok: false,
          reason: 'failed',
          deferred: all,
          // Jev held back by the cap matters more than a local model that isn't there.
          detail: detail === MONTHLY_CAP_HELD && NOT_RUN.has(failed) ? detail : failed,
        };
      return done();
    },
  };
}

export type EventClassifier = ReturnType<typeof createEventClassifier>;

/**
 * Jev returns calibrated probabilities, not prose. The score weights unusual at
 * half of suspicious; the reason says how sure it was.
 */
function fromJev(a: JevAnswer, model?: string, durationMs?: number): LabelledEvent {
  const p = a.probabilities;
  const pct = Math.round(p[a.label] * 100);
  return {
    eventId: a.id,
    label: a.label,
    score: Math.min(1, p.suspicious + p.unusual / 2),
    reason: `Jev: ${pct}% ${a.label}, confidence ${a.confidence.toFixed(2)}`,
    by: 'jev',
    tier: 'jev',
    probabilities: p,
    confidence: a.confidence,
    ...(model ? { model } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
  };
}
