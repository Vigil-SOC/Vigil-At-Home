import { describe, expect, it } from 'vitest';
import { DetectionEngine } from '../engine.js';
import { MemoryProposalStore, RulePipeline } from '../proposals/pipeline.js';
import { RuleReviewer } from '../proposals/reviewer.js';
import { summarizeTelemetry } from '../proposals/telemetry.js';
import { detectionReadTools, runRuleReview, type AnalyzeRunner } from '../proposals/tools.js';
import { MemoryEventHistory, memoryStores } from '../state/stores.js';
import type { DetectionEvent, DetectionRule } from '../types.js';
import { ev, proc, testRule } from './fixtures.js';

const NOW = 1_790_000_000_000;
const HOUR = 3_600_000;

function setup(rules: DetectionRule[] = [], events: DetectionEvent[] = []) {
  const stores = memoryStores();
  const history = new MemoryEventHistory();
  for (const e of events) history.append(e);
  const engine = new DetectionEngine(rules, stores, { recordHistory: false });
  return { stores, history, engine };
}

describe('Jev-enhanced rule suggestion engine', () => {
  it('separates calibrated Jev leads from score-0 local hints and ranks by calibrated risk', () => {
    const { engine, history } = setup();
    const summary = summarizeTelemetry({
      engine,
      history,
      from: NOW - 24 * HOUR,
      to: NOW,
      flagged: [
        // Noisy local model hint (score 0) repeated 5 times
        ...Array.from({ length: 5 }, () => ({
          kind: 'process.exec',
          subject: '/usr/bin/git',
          label: 'suspicious' as const,
          by: 'local' as const,
          score: 0,
          commandLine: '/usr/bin/git status',
        })),
        // High-confidence Jev lead seen once
        {
          kind: 'process.exec',
          subject: '/tmp/.hidden/dropper',
          label: 'suspicious',
          by: 'jev',
          score: 0.94,
          pSuspicious: 0.91,
          confidence: 0.88,
          reason: 'Jev: 91% suspicious, confidence 0.88',
          commandLine: '/tmp/.hidden/dropper --persist',
        },
        // Lower-score Jev unusual lead
        {
          kind: 'process.exec',
          subject: '/tmp/odd-script',
          label: 'unusual',
          by: 'jev',
          score: 0.42,
          pSuspicious: 0.12,
          confidence: 0.72,
          commandLine: '/tmp/odd-script --run',
        },
      ],
    });
    expect(summary.flaggedByClassifier.map((f) => f.what)).toEqual([
      '/tmp/.hidden/dropper',
      '/tmp/odd-script',
    ]);
    expect(summary.flaggedByClassifier[0]).toMatchObject({
      by: 'jev',
      maxScore: 0.94,
      pSuspicious: 0.91,
      avgConfidence: 0.88,
    });
    expect(summary.weakHints).toHaveLength(1);
    expect(summary.weakHints![0]).toMatchObject({ what: '/usr/bin/git', count: 5 });
  });

  it('computes deterministic Jev replay coverage on new rules and warns if tuning hides Jev-suspicious hits', () => {
    const e1 = ev({
      id: 'evt-1',
      ts: NOW - 2 * HOUR,
      kind: 'process.exec',
      process: proc({ path: '/tmp/.bad/agent', signing: 'unsigned' }),
    });
    const e2 = ev({
      id: 'evt-2',
      ts: NOW - HOUR,
      kind: 'process.exec',
      process: proc({ path: '/tmp/.bad/agent', signing: 'unsigned' }),
    });
    const noisyRule = testRule({
      id: 'noisy-tmp',
      name: 'Unsigned in tmp',
      mode: 'alert',
      eventKinds: ['process.exec'],
      condition: { field: 'process.path', op: 'startsWith', value: '/tmp/' },
    });
    const { engine, history } = setup([noisyRule], [e1, e2]);
    const labels = new Map([
      [
        'evt-1',
        {
          label: 'suspicious' as const,
          score: 0.92,
          by: 'jev' as const,
          probabilities: { benign: 0.03, unusual: 0.05, suspicious: 0.92 },
          confidence: 0.89,
        },
      ],
      [
        'evt-2',
        {
          label: 'benign' as const,
          score: 0.04,
          by: 'jev' as const,
          probabilities: { benign: 0.95, unusual: 0.04, suspicious: 0.01 },
          confidence: 0.91,
        },
      ],
    ]);
    const pipeline = new RulePipeline(engine, history, new MemoryProposalStore(), {
      now: () => NOW,
      labelOf: (id) => labels.get(id),
    });

    const newRes = pipeline.submitRule(
      {
        rule: {
          id: 'catch-dot-bad',
          name: 'Catch .bad dropper',
          severity: 'high',
          eventKinds: ['process.exec'],
          condition: { field: 'process.path', op: 'startsWith', value: '/tmp/.bad/' },
          reasons: ['An unsigned program ran from a hidden temporary folder.'],
        },
        rationale: 'Detects unsigned dropper running from hidden /tmp/.bad directory.',
        evidence: ['Jev flagged evt-1 at 92% suspicious'],
      },
      'claude',
    );
    expect(newRes.ok).toBe(true);
    const pNew = pipeline.get(newRes.proposalId!)!;
    expect(pNew.jev).toEqual({
      checked: 2,
      flagged: 1,
      suspicious: 1,
      avgSuspiciousProb: 0.92,
      ratedBenign: 1,
      avgBenignProb: 0.95,
    });

    const tuneRes = pipeline.submitTuning(
      {
        ruleId: 'noisy-tmp',
        addExclusion: { field: 'process.path', op: 'eq', value: '/tmp/.bad/agent' },
        rationale: 'Exclude noisy path from tmp rule.',
        evidence: ['Seen twice'],
      },
      'claude',
    );
    expect(tuneRes.ok).toBe(true);
    const pTune = pipeline.get(tuneRes.proposalId!)!;
    expect(pTune.jev).toMatchObject({ checked: 2, suspicious: 1, ratedBenign: 1 });
    expect(pTune.lint.warnings.some((w) => w.includes('Jev rated 1'))).toBe(true);
  });

  it('pre-ranks gap candidates, checks rule noise, and adds advisory Jev proposal review', async () => {
    const benignTool = ev({
      id: 'e-ok',
      ts: NOW - 2 * HOUR,
      kind: 'process.exec',
      process: proc({
        path: '/usr/bin/curl',
        args: ['curl', 'https://example.com/health'],
        signing: 'apple',
      }),
    });
    const badTool = ev({
      id: 'e-bad',
      ts: NOW - HOUR,
      kind: 'process.exec',
      process: proc({
        path: '/usr/bin/osascript',
        args: ['osascript', '-e', 'display dialog "Password:" with hidden answer'],
        signing: 'apple',
      }),
    });
    const noisyRule = testRule({
      id: 'alert-curl',
      name: 'Curl alert',
      mode: 'alert',
      eventKinds: ['process.exec'],
      condition: { field: 'process.path', op: 'eq', value: '/usr/bin/curl' },
    });
    const { engine, history } = setup([noisyRule], [benignTool, badTool]);
    // Record enough fires so the alert rule qualifies for proactive Jev noise checking.
    engine.stores.ruleState.put({ ruleId: 'alert-curl', fired: 4, lastFiredAt: NOW });
    const pipeline = new RulePipeline(engine, history, new MemoryProposalStore(), {
      now: () => NOW,
    });

    const ctx = {
      engine,
      pipeline,
      history,
      now: () => NOW,
      ruleMatchSamples: () => [
        {
          ruleId: 'alert-curl',
          ruleName: 'Curl alert',
          line: 'process started /usr/bin/curl args=https://example.com',
        },
        {
          ruleId: 'alert-curl',
          ruleName: 'Curl alert',
          line: 'process started /usr/bin/curl args=https://example.com/2',
        },
      ],
      jevTriage: {
        scoreGapCandidates: async (items: ReadonlyArray<{ key: string; line: string }>) =>
          Object.fromEntries(
            items.map((it) => [
              it.key,
              it.line.includes('osascript')
                ? { label: 'suspicious' as const, pSuspicious: 0.91, confidence: 0.87 }
                : { label: 'benign' as const, pSuspicious: 0.02, confidence: 0.94 },
            ]),
          ),
        scoreRuleNoise: async (samples: ReadonlyArray<{ key: string }>) =>
          Object.fromEntries(
            samples.map((s) => [s.key, { benign: true, pBenign: 0.96, confidence: 0.9 }]),
          ),
        reviewProposal: async () => ({
          verdict: 'broad' as const,
          probability: 0.82,
          confidence: 0.78,
          durationMs: 140,
        }),
      },
    };

    // 1. Verify get_telemetry_summary attaches Jev pre-ranking and proactive noise rate.
    const tools = detectionReadTools(ctx);
    const summaryTool = tools.find((t) => t.name === 'get_telemetry_summary')!;
    const summary = (await summaryTool.run({ sinceHours: 24 })) as ReturnType<
      typeof summarizeTelemetry
    >;
    expect(summary.rareToolCommands[0]!.program).toBe('/usr/bin/osascript');
    expect(summary.rareToolCommands[0]!.jevRisk).toMatchObject({
      label: 'suspicious',
      pSuspicious: 0.91,
    });
    expect(summary.rules.find((r) => r.id === 'alert-curl')?.jevNoise).toEqual({
      sampled: 2,
      ratedBenign: 2,
      avgBenignProb: 0.96,
    });

    // 2. Verify runRuleReview attaches advisory Jev second-opinion + broadness warning without rejecting.
    const runner: AnalyzeRunner = {
      run: async (req) => ({
        ok: true,
        provider: 'claude',
        value: req.output.parse({
          newRules: [
            {
              ruleJson: JSON.stringify({
                id: 'fake-password-dialog',
                name: 'Fake password dialog',
                severity: 'high',
                eventKinds: ['process.exec'],
                condition: {
                  field: 'process.commandLine',
                  op: 'contains',
                  value: 'with hidden answer',
                },
                reasons: ['osascript showed a hidden password prompt.'],
              }),
              rationale: 'Catches osascript password prompts flagged by Jev.',
              evidence: ['osascript hidden answer'],
            },
          ],
          tunings: [],
          retirements: [],
          summary: 'Proposed one rule for osascript password prompts.',
        }),
      }),
    };
    const res = await runRuleReview(runner, ctx);
    expect(res.ok).toBe(true);
    const queued = pipeline.list().find((p) => p.status === 'awaiting_review')!;
    expect(queued.jevReview).toEqual({
      verdict: 'broad',
      probability: 0.82,
      confidence: 0.78,
      durationMs: 140,
    });
    expect(queued.lint.warnings.some((w) => w.includes('potentially broad'))).toBe(true);
  });

  it('accelerates RuleReviewer when Jev caught a high-confidence unmatched suspicious event', async () => {
    let t = NOW;
    const { engine, history } = setup();
    const pipeline = new RulePipeline(engine, history, new MemoryProposalStore(), { now: () => t });
    let runs = 0;
    let urgentLead = false;
    const reviewer = new RuleReviewer(
      () => ({
        run: async (req) => {
          runs++;
          return {
            ok: true,
            provider: 'claude',
            value: req.output.parse({
              newRules: [],
              tunings: [],
              retirements: [],
              summary: 'No changes.',
            }),
          };
        },
      }),
      { engine, pipeline, history, now: () => t },
      undefined,
      {
        intervalMs: 24 * HOUR,
        urgentIntervalMs: 2 * HOUR,
        minNewEvents: 200,
        countEvents: () => 5,
        hasUrgentJevLead: () => urgentLead,
        now: () => t,
      },
    );
    // Not enough events and no urgent Jev lead -> skipped.
    expect(await reviewer.maybeRun()).toEqual({ ran: false, reason: 'too_little_activity' });
    // Urgent Jev lead arrives -> runs immediately even with < 200 events.
    urgentLead = true;
    expect((await reviewer.maybeRun()).ran).toBe(true);
    expect(runs).toBe(1);
    // 1 hour later -> still inside 2h urgent cooldown.
    t += HOUR;
    expect(await reviewer.maybeRun()).toEqual({ ran: false, reason: 'not_due' });
    // 2.5 hours later -> runs early instead of waiting 24h!
    t += 1.5 * HOUR;
    expect((await reviewer.maybeRun()).ran).toBe(true);
    expect(runs).toBe(2);
  });
});
