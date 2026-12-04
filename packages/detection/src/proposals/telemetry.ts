import { replaceEmails } from '@vigil/core/email';
import type { DetectionEngine } from '../engine.js';
import type { EventHistory } from '../state/stores.js';
import type { DetectionEvent, DetectionEventKind } from '../types.js';
import type { RulePipeline } from './pipeline.js';

/** Calibrated Jev pre-triage risk score attached to a gap candidate. */
export interface JevCandidateScore {
  label: 'benign' | 'unusual' | 'suspicious';
  pSuspicious: number;
  confidence: number;
}

/**
 * A compact, redacted digest of recent activity for rule-proposal runs.
 * The AI never sees raw events: only aggregates, program paths with the home
 * folder replaced by ~, domains without URLs, and a few rare command lines of
 * built-in tools with home folders, emails and token-like strings removed.
 */
export interface TelemetrySummary {
  window: { from: string; to: string; events: number };
  countsByKind: Partial<Record<DetectionEventKind, number>>;
  topTalkers: Array<{
    program: string;
    signing: string;
    connections: number;
    distinctDestinations: number;
    sampleDomains: string[];
  }>;
  untrustedPrograms: Array<{
    program: string;
    signing: string;
    launches: number;
    fromInternet: boolean;
    jevRisk?: JevCandidateScore;
  }>;
  newLoginItems: Array<{ item: string; program: string; jevRisk?: JevCandidateScore }>;
  /**
   * Built-in tools attackers lean on (osascript, security, curl, shells,
   * interpreters) run with a command line seen only once or twice in the
   * window. Gaps show up here even when no classifier labelled anything.
   */
  rareToolCommands: Array<{
    program: string;
    example: string;
    count: number;
    jevRisk?: JevCandidateScore;
  }>;
  listeners: Array<{
    program: string;
    port?: number;
    address?: string;
    jevRisk?: JevCandidateScore;
  }>;
  newExtensions: Array<{ browser: string; id: string; name?: string; permissions: string[] }>;
  rules: Array<{
    id: string;
    name: string;
    mode: string;
    fired: number;
    markedSafe: number;
    confirmed: number;
    /** Proactive Jev noise check on recent matches of alert/shadow rules. */
    jevNoise?: { sampled: number; ratedBenign: number; avgBenignProb: number };
  }>;
  /**
   * Activity no rule matched that a scored classifier (Jev or cloud LLM)
   * labelled unusual or suspicious. Sorted by calibrated risk, then count.
   * Uncalibrated local-model score-0 hints are kept separately in `weakHints`.
   */
  flaggedByClassifier: Array<{
    what: string;
    kind: string;
    label: 'unusual' | 'suspicious';
    count: number;
    /** Which classifier tier produced the strongest signal on this lead. */
    by?: 'jev' | 'cloud' | 'local' | 'model';
    /** Highest calibrated risk score (0-1) seen in this group. */
    maxScore?: number;
    /** Highest Jev P(suspicious) seen in this group, when Jev labelled it. */
    pSuspicious?: number;
    /** Average Jev confidence (0-1) across Jev-labelled events in this group. */
    avgConfidence?: number;
    reason?: string;
    /** One redacted command line, so a proposed rule can name the exact arguments. */
    example?: string;
    /** Up to two distinct redacted command lines when the same program ran varied args. */
    examples?: string[];
  }>;
  /**
   * Uncalibrated local-model hints (score 0). Kept separate so weak local
   * guesses never crowd out calibrated Jev leads.
   */
  weakHints?: Array<{
    what: string;
    kind: string;
    label: 'unusual' | 'suspicious';
    count: number;
    example?: string;
  }>;
  recentProposals: Array<{
    id: string;
    kind: string;
    ruleId: string;
    status: string;
    userNote?: string;
  }>;
  lists: Array<{ name: string; size: number }>;
}

/** One event the classifier flagged and no rule explained. The app supplies these. */
export interface FlaggedEvent {
  kind: string;
  /** Program path, host or item the label is about. Redacted here. */
  subject: string;
  label: 'unusual' | 'suspicious';
  /** Which classifier tier labelled it ('jev', 'cloud', 'local', or legacy 'model'). */
  by?: 'jev' | 'cloud' | 'local' | 'model';
  /** Calibrated risk score (0-1). Local-model hints carry score 0. */
  score?: number;
  /** Jev calibrated P(suspicious) when available. */
  pSuspicious?: number;
  /** Jev calibrated confidence (0-1) when available. */
  confidence?: number;
  reason?: string;
  /** The program's command line, when there is one. Redacted here. */
  commandLine?: string;
}

const HOME = /^\/Users\/[^/]+/;
const LIVING_OFF_THE_LAND = new Set([
  'osascript',
  'security',
  'curl',
  'nscurl',
  'bash',
  'sh',
  'zsh',
  'dash',
  'python3',
  'python',
  'perl',
  'ruby',
  'base64',
  'openssl',
  'launchctl',
  'xattr',
  'sqlite3',
  'ditto',
  'screencapture',
  'dscl',
  'funzip',
]);
const RARE_MAX_COUNT = 2;
/** macOS's own tool folders, protected by SIP. Some sensors don't report signing on launches. */
const SYSTEM_TOOL_DIRS = [
  '/bin/',
  '/usr/bin/',
  '/sbin/',
  '/usr/sbin/',
  '/usr/libexec/',
  '/System/',
];
const isSystemTool = (p: string) => SYSTEM_TOOL_DIRS.some((d) => p.startsWith(d));
const RARE_MAX_KEYS = 5000;
const HOME_ANYWHERE = /\/Users\/[^/\s'"]+/g;
/** Long random-looking runs: API keys, bearer tokens, session ids. */
const TOKEN = /[A-Za-z0-9+/_=-]{32,}/g;

/** A command line with home folders, emails and anything token-like removed. */
export function redactCommandLine(c: string): string {
  return replaceEmails(c.replace(HOME_ANYWHERE, '~')).replace(TOKEN, '<token>').slice(0, 240);
}

export function redactPath(p: string | undefined): string {
  if (!p) return 'unknown';
  return replaceEmails(p.replace(HOME, '~'));
}

function top<T>(m: Map<string, T>, n: number, score: (t: T) => number): Array<[string, T]> {
  return [...m.entries()].sort((a, b) => score(b[1]) - score(a[1])).slice(0, n);
}

export function summarizeTelemetry(opts: {
  history: EventHistory;
  engine: DetectionEngine;
  pipeline?: RulePipeline;
  flagged?: Iterable<FlaggedEvent>;
  from: number;
  to: number;
}): TelemetrySummary {
  const counts: Partial<Record<DetectionEventKind, number>> = {};
  const talkers = new Map<
    string,
    { signing: string; connections: number; dests: Set<string>; domains: Set<string> }
  >();
  const untrusted = new Map<string, { signing: string; launches: number; fromInternet: boolean }>();
  const loginItems = new Map<string, { program: string }>();
  const listeners = new Map<string, { program: string; port?: number; address?: string }>();
  const exts = new Map<
    string,
    { browser: string; id: string; name?: string; permissions: string[] }
  >();
  const toolCmds = new Map<string, { program: string; count: number; last: number }>();
  let events = 0;

  const add = (e: DetectionEvent) => {
    events++;
    counts[e.kind] = (counts[e.kind] ?? 0) + 1;
    const proc = 'process' in e ? e.process : undefined;
    const prog = redactPath(proc?.path);
    const signing = proc?.signing ?? 'unknown';
    switch (e.kind) {
      case 'network.connection': {
        if (e.direction !== 'outbound') break;
        let t = talkers.get(prog);
        if (!t) {
          t = { signing, connections: 0, dests: new Set(), domains: new Set() };
          talkers.set(prog, t);
        }
        t.connections++;
        const dest = e.remoteHost ?? e.remoteAddress;
        if (t.dests.size < 1000) t.dests.add(dest);
        if (e.remoteHost && t.domains.size < 5) t.domains.add(e.remoteHost);
        break;
      }
      case 'process.exec': {
        const base = proc?.path.slice(proc.path.lastIndexOf('/') + 1) ?? '';
        if (proc?.args?.length && isSystemTool(proc.path) && LIVING_OFF_THE_LAND.has(base)) {
          const example = redactCommandLine(proc.args.join(' '));
          const c = toolCmds.get(example);
          if (c) {
            c.count++;
            c.last = e.ts;
          } else if (toolCmds.size < RARE_MAX_KEYS) {
            toolCmds.set(example, { program: prog, count: 1, last: e.ts });
          }
        }
        if (signing === 'unsigned' || signing === 'adhoc' || signing === 'invalid') {
          const u = untrusted.get(prog) ?? { signing, launches: 0, fromInternet: false };
          u.launches++;
          u.fromInternet ||= !!(e.process as { quarantine?: unknown }).quarantine;
          untrusted.set(prog, u);
        }
        break;
      }
      case 'persistence': {
        if (e.change !== 'removed') {
          loginItems.set(redactPath(e.path), { program: redactPath(e.program) });
        }
        break;
      }
      case 'network.listen': {
        const listener: { program: string; port?: number; address?: string } = {
          program: prog,
          port: e.localPort,
        };
        if (e.localAddress) listener.address = e.localAddress;
        listeners.set(`${prog}:${e.localPort}`, listener);
        break;
      }
      case 'browser.extension': {
        if (e.change !== 'removed') {
          const x: { browser: string; id: string; name?: string; permissions: string[] } = {
            browser: e.browser,
            id: e.extensionId,
            permissions: e.permissions ?? [],
          };
          if (e.name) x.name = e.name;
          exts.set(`${e.browser}:${e.extensionId}`, x);
        }
        break;
      }
      default:
        break;
    }
  };
  for (const e of opts.history.range(opts.from, opts.to)) add(e);

  const since = opts.from;
  const rules = opts.engine.listRules().map((r) => {
    const vs = opts.engine.stores.ruleState.verdicts(r.id, since);
    return {
      id: r.id,
      name: r.name,
      mode: r.effectiveMode,
      fired: opts.engine.stores.ruleState.get(r.id)?.fired ?? 0,
      markedSafe: vs.filter((v) => v.verdict === 'benign').length,
      confirmed: vs.filter((v) => v.verdict === 'malicious').length,
    };
  });

  interface FlagAcc {
    entry: TelemetrySummary['flaggedByClassifier'][number];
    confSum: number;
    confCount: number;
    examples: Set<string>;
  }
  const flagged = new Map<string, FlagAcc>();
  const weak = new Map<string, NonNullable<TelemetrySummary['weakHints']>[number]>();
  for (const f of opts.flagged ?? []) {
    const what = redactPath(f.subject).slice(0, 200);
    const isWeakLocal = f.by === 'local' || (f.by === 'model' && f.score === 0);
    const cmd = f.commandLine ? redactCommandLine(f.commandLine) : undefined;
    if (isWeakLocal) {
      const key = `${f.kind}|${what}|${f.label}`;
      const cur = weak.get(key);
      if (cur) cur.count++;
      else {
        const w: NonNullable<TelemetrySummary['weakHints']>[number] = {
          what,
          kind: f.kind,
          label: f.label,
          count: 1,
        };
        if (cmd) w.example = cmd;
        weak.set(key, w);
      }
      continue;
    }
    const key = `${f.kind}|${what}|${f.label}`;
    const cur = flagged.get(key);
    if (cur) {
      cur.entry.count++;
      if (
        f.score !== undefined &&
        (cur.entry.maxScore === undefined || f.score > cur.entry.maxScore)
      ) {
        cur.entry.maxScore = Number(f.score.toFixed(3));
        if (f.by) cur.entry.by = f.by;
      } else if (f.by === 'jev') {
        cur.entry.by = 'jev';
      }
      if (
        f.pSuspicious !== undefined &&
        (cur.entry.pSuspicious === undefined || f.pSuspicious > cur.entry.pSuspicious)
      ) {
        cur.entry.pSuspicious = Number(f.pSuspicious.toFixed(3));
      }
      if (f.confidence !== undefined) {
        cur.confSum += f.confidence;
        cur.confCount++;
        cur.entry.avgConfidence = Number((cur.confSum / cur.confCount).toFixed(3));
      }
      if (cmd && cur.examples.size < 2 && !cur.examples.has(cmd)) {
        cur.examples.add(cmd);
        cur.entry.examples = [...cur.examples];
      }
    } else {
      const entry: TelemetrySummary['flaggedByClassifier'][number] = {
        what,
        kind: f.kind,
        label: f.label,
        count: 1,
      };
      if (f.by) entry.by = f.by;
      if (f.score !== undefined) entry.maxScore = Number(f.score.toFixed(3));
      if (f.pSuspicious !== undefined) entry.pSuspicious = Number(f.pSuspicious.toFixed(3));
      if (f.confidence !== undefined) entry.avgConfidence = Number(f.confidence.toFixed(3));
      if (f.reason) entry.reason = replaceEmails(f.reason).slice(0, 200);
      const examples = new Set<string>();
      if (cmd) {
        entry.example = cmd;
        examples.add(cmd);
      }
      flagged.set(key, {
        entry,
        confSum: f.confidence ?? 0,
        confCount: f.confidence !== undefined ? 1 : 0,
        examples,
      });
    }
  }
  const flaggedByClassifier = [...flagged.values()]
    .map((x) => x.entry)
    .sort((a, b) => {
      const sa = a.maxScore ?? (a.label === 'suspicious' ? 0.5 : 0.2);
      const sb = b.maxScore ?? (b.label === 'suspicious' ? 0.5 : 0.2);
      if (sb !== sa) return sb - sa;
      if ((b.by === 'jev' ? 1 : 0) !== (a.by === 'jev' ? 1 : 0))
        return (b.by === 'jev' ? 1 : 0) - (a.by === 'jev' ? 1 : 0);
      if (a.label !== b.label) return a.label === 'suspicious' ? -1 : 1;
      return b.count - a.count;
    })
    .slice(0, 25);
  const weakHints = [...weak.values()]
    .sort((a, b) => (a.label === b.label ? b.count - a.count : a.label === 'suspicious' ? -1 : 1))
    .slice(0, 10);

  const recentProposals = (opts.pipeline?.list() ?? []).slice(0, 10).map((p) => {
    const r: TelemetrySummary['recentProposals'][number] = {
      id: p.id,
      kind: p.kind,
      ruleId: p.rule.id,
      status: p.status,
    };
    if (p.decisionNote !== undefined) r.userNote = p.decisionNote;
    return r;
  });

  return {
    window: {
      from: new Date(opts.from).toISOString(),
      to: new Date(opts.to).toISOString(),
      events,
    },
    countsByKind: counts,
    topTalkers: top(talkers, 15, (t) => t.connections).map(([program, t]) => ({
      program,
      signing: t.signing,
      connections: t.connections,
      distinctDestinations: t.dests.size,
      sampleDomains: [...t.domains],
    })),
    untrustedPrograms: top(untrusted, 20, (u) => u.launches).map(([program, u]) => ({
      program,
      ...u,
    })),
    newLoginItems: [...loginItems.entries()].slice(0, 20).map(([item, v]) => ({ item, ...v })),
    rareToolCommands: [...toolCmds.entries()]
      .filter(([, c]) => c.count <= RARE_MAX_COUNT)
      .sort((a, b) => b[1].last - a[1].last)
      .slice(0, 25)
      .map(([example, c]) => ({ program: c.program, example, count: c.count })),
    listeners: [...listeners.values()].slice(0, 20),
    newExtensions: [...exts.values()].slice(0, 20),
    rules,
    flaggedByClassifier,
    ...(weakHints.length > 0 ? { weakHints } : {}),
    recentProposals,
    lists: opts.engine.stores.lists
      .names()
      .map((name) => ({ name, size: opts.engine.stores.lists.size(name) })),
  };
}
