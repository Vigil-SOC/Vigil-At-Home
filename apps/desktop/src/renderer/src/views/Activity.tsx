import type { AgentTag, EventKind, RuleMode, SensorEvent } from '@vigil/core';
import {
  AppWindow,
  Bot,
  ChevronDown,
  ChevronRight,
  FileText,
  Globe,
  Pause,
  Play,
  Puzzle,
  Radio,
  Rocket,
  Search,
  ShieldAlert,
  ShieldCheck,
  X,
} from 'lucide-react';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { EventGroup, EventLabel, EventOutcome, EventView } from '../../../shared/ipc';
import { useLive, vigil } from '../api';
import { liveLoader } from '../live';
import { useToast } from '../components/Toasts';
import { AgentField, toolRequestFields } from '../components/ToolRequestFields';
import { Button, Card, Chip, Segmented, StatusMark } from '../components/ui';
import { realProcess } from '../evidence';
import { actorLabel, clock, describeAction, describeEvent, timeAgo, timeOfDay } from '../format';
import { matchText } from '../rule-modes';
import { actionErrorText, sameAlert } from '../decision';
import { parseActivityParam, VIGIL_CONNECTOR, VIGIL_SELF } from './agents-format';
import { appendOlder } from './activity-rows';
import { PageHead } from './AppShell';
import { onRovingKeyDown } from '../components/roving';
import { computer, onLinux } from '../platform';

const UNDOABLE = new Set([
  'process.suspend',
  'network.block',
  'file.quarantine',
  'santa.rule.set',
  'persistence.disable',
]);

type Tab = 'sees' | 'did';

/** What an opened event needs to name its agent and link to its session. */
export interface AgentLinks {
  /** The agent's name, or its id when Vigil doesn't list it. */
  nameOf: (id: string) => string;
  go?: ((route: string) => void) | undefined;
}

/** Agent names for opened events and the filter chip. Names only, so no stats are read. */
export function useAgentLinks(go?: (route: string) => void): AgentLinks {
  const [agents] = useLive(() => vigil.listAgentNames());
  return {
    nameOf: (id) =>
      id === VIGIL_SELF
        ? 'Vigil’s own AI helper'
        : id === VIGIL_CONNECTOR
          ? 'A pack connector'
          : (agents?.find((a) => a.id === id)?.name ?? id),
    go,
  };
}

/**
 * `selected` narrows the feed to one agent (`agent-<id>`) or one of its
 * sessions (`session-<hex>`), as linked from the Agents page.
 */
export function ActivityView({
  selected,
  go,
}: {
  selected?: string | undefined;
  go?: (route: string) => void;
}) {
  const [tab, setTab] = useState<Tab>('sees');
  const filter = parseActivityParam(selected);
  const filtered = !!(filter.agent || filter.session || filter.rule || filter.view);
  const links = useAgentLinks(go);
  // A link to an agent's activity always lands on the feed.
  useEffect(() => {
    if (filtered) setTab('sees');
  }, [selected, filtered]);
  return (
    <div className="page">
      <PageHead
        title="Activity"
        purpose={`Everything Vigil looks at on this ${computer}, what its rules made of it, and every action it took.`}
      />
      <div className="tabs" role="tablist" onKeyDown={onRovingKeyDown}>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'sees'}
          tabIndex={tab === 'sees' ? 0 : -1}
          onClick={() => setTab('sees')}
        >
          What Vigil sees
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'did'}
          tabIndex={tab === 'did' ? 0 : -1}
          onClick={() => setTab('did')}
        >
          What Vigil did
        </button>
      </div>
      {tab === 'sees' ? <EventFeed filter={filter} links={links} /> : <ActionLog go={go} />}
    </div>
  );
}

// ---------------------------------------------------------------- what Vigil sees

const GROUPS: { value: EventGroup | 'all'; label: string }[] = [
  { value: 'all', label: 'All' },
  { value: 'programs', label: 'Programs' },
  { value: 'network', label: 'Network' },
  { value: 'files', label: 'Files' },
  { value: 'startup', label: 'Startup & extensions' },
  { value: 'system', label: onLinux ? 'System alerts' : 'macOS alerts' },
  { value: 'agents', label: 'Agent requests' },
];

const PAGE = 100;

/** Matches TEXT_SEARCH_WINDOW_MS in shared/ipc.ts (not imported, to keep zod out of the renderer). */
const SEARCH_WINDOW_MS = 24 * 60 * 60 * 1000;
/** Match EVENT_STATS_TTL_MS and EVENT_PROGRAMS_TTL_MS in main/service.ts. */
const STATS_TTL_MS = 5_000;
const PROGRAMS_TTL_MS = 60_000;

type FeedScope = 'all' | 'matched' | 'flagged' | 'jev';

function EventFeed({
  filter,
  links,
}: {
  filter: { agent?: string; session?: string; rule?: string; view?: 'flagged' | 'jev' };
  links: AgentLinks;
}) {
  const [group, setGroup] = useState<EventGroup | 'all'>('all');
  const [scope, setScope] = useState<FeedScope>(filter.view ?? 'all');
  const [text, setText] = useState('');
  const [paused, setPaused] = useState(false);
  const [rows, setRows] = useState<EventView[]>();
  const rowsRef = useRef(rows);
  rowsRef.current = rows;
  const [more, setMore] = useState(false);
  /** With a search: how far back it has looked so far. */
  const [searchedTo, setSearchedTo] = useState<number>();
  const [waiting, setWaiting] = useState(0);
  const [open, setOpen] = useState<string>();
  const [stats, reloadStats] = useLive(() => vigil.eventStats());

  // Sync deep-link filter (`activity/flagged` or `activity/jev`) into the scope selector,
  // and clear back to `all` when navigating away from a deep link to plain `activity`.
  const prevView = useRef(filter.view);
  useEffect(() => {
    if (filter.view) setScope(filter.view);
    else if (prevView.current) setScope('all');
    prevView.current = filter.view;
  }, [filter.view]);

  const query = {
    ...(group !== 'all' ? { group } : {}),
    ...(scope === 'matched' ? { matchedOnly: true } : {}),
    ...(scope === 'flagged' ? { flaggedOnly: true } : {}),
    ...(scope === 'jev' ? { jevOnly: true } : {}),
    ...(text.trim() ? { text: text.trim() } : {}),
    ...(filter.agent ? { agent: filter.agent } : {}),
    ...(filter.session ? { agentSession: filter.session } : {}),
    ...(filter.rule ? { rule: filter.rule } : {}),
    limit: PAGE,
  };
  const queryRef = useRef(query);
  queryRef.current = query;
  const pausedRef = useRef(paused);
  pausedRef.current = paused;
  /** The filters the rows on screen were loaded for. */
  const rowsKey = useRef<string>(undefined);

  // One load in flight at a time: a busy Mac sends a batch every second, and
  // a text search over a day of its events can take longer than that.
  const feed = useRef(
    liveLoader(
      async () => {
        const from = Date.now();
        const q = queryRef.current;
        return { r: await vigil.listEvents(q), from, text: !!q.text, key: JSON.stringify(q) };
      },
      ({ r, from, text, key }) => {
        rowsKey.current = key;
        setRows(r);
        setMore(r.length === PAGE);
        setSearchedTo(text ? from - SEARCH_WINDOW_MS : undefined);
        setWaiting(0);
      },
    ),
  ).current;
  const load = feed.reload;

  // Reload when the filters change (search waits for typing to settle).
  const key = JSON.stringify(query);
  useEffect(() => {
    // New filters: an answer still on its way for the old ones never lands,
    // even one that arrives while the new search waits for typing to settle.
    feed.invalidate();
    const t = setTimeout(feed.reload, text ? 250 : 0);
    return () => clearTimeout(t);
  }, [key, feed, text]);

  // New events arrive in batches at most once a second. Main reuses the
  // counts for a few seconds and the programs number for a minute, so they
  // are asked for again once each has expired after the last batch:
  // otherwise a quiet Mac would keep showing numbers from before it.
  useEffect(() => {
    let again: ReturnType<typeof setTimeout>[] = [];
    const off = vigil.on('events', (n) => {
      reloadStats();
      again.forEach(clearTimeout);
      again = [STATS_TTL_MS, PROGRAMS_TTL_MS].map((ms) => setTimeout(reloadStats, ms + 250));
      if (pausedRef.current) setWaiting((w) => w + n);
      else load();
    });
    return () => {
      off();
      again.forEach(clearTimeout);
    };
  }, [load, reloadStats]);

  // A search looks back one day at a time, so it never scans the whole history at once.
  const searching = searchedTo !== undefined;
  const oldestKept = Date.now() - (stats?.retentionDays ?? 30) * 24 * 60 * 60 * 1000;
  const canSearchBack = searching && !more && searchedTo > oldestKept;

  const older = async () => {
    const q = queryRef.current;
    // The rows on screen are still the previous filters' until the new ones load.
    if (rowsKey.current !== JSON.stringify(q)) return;
    const last = more ? rows?.at(-1) : undefined;
    const before = last ? last.event.ts : searchedTo;
    if (before === undefined) return;
    const current = feed.guard();
    const r = await vigil.listEvents({
      ...q,
      before,
      ...(last ? { beforeId: last.event.id } : {}),
    });
    // Filters changed while it loaded: these rows belong to the old ones.
    if (!current()) return;
    // A live refresh may have replaced the rows meanwhile: add the older page
    // after the row it was asked from, in whatever rows are current. If that
    // row has scrolled off the newest page, the page no longer joins on.
    const joined = appendOlder(rowsRef.current ?? [], r, last?.event.id);
    if (!joined) return;
    setRows(joined);
    setMore(r.length === PAGE);
    if (searching) setSearchedTo(before - SEARCH_WINDOW_MS);
  };

  // Rows on screen win over numbers that may be a few seconds old.
  const newest = Math.max(stats?.newest ?? 0, rows?.[0]?.event.ts ?? 0) || null;
  const empty = stats && newest === null;

  return (
    <div className="col" style={{ gap: 16 }}>
      <div className="stat-strip">
        {/* Until the numbers arrive, say so rather than show a zero that isn't true. */}
        <Stat label="Events in the last hour" value={count(stats?.lastHour)} />
        <Stat label="Programs started" value={count(stats?.programsLastHour)} />
        <Stat label="Matched a rule" value={count(stats?.matchedLastHour)} />
        <Stat
          label="Latest event"
          value={!stats ? '…' : newest ? timeAgo(newest) : 'None yet'}
          live={!paused && !!newest}
        />
      </div>

      <div className="row feed-controls">
        <Segmented label="Kind of event" value={group} options={GROUPS} onChange={setGroup} />
        <Segmented
          label="Which events"
          value={scope}
          options={[
            { value: 'all', label: 'Everything' },
            { value: 'matched', label: 'Rule matches' },
            { value: 'flagged', label: 'Flagged by AI' },
            { value: 'jev', label: 'Screened by Jev' },
          ]}
          onChange={setScope}
        />
        <label className="search grow">
          <Search size={14} />
          <input
            type="search"
            placeholder="Search programs, paths, addresses"
            value={text}
            onChange={(e) => setText(e.target.value)}
          />
        </label>
        {(filter.agent || filter.session || filter.rule) && (
          <span className="chip accent filter-chip">
            {filter.rule
              ? `Rule: ${ruleName(rows, filter.rule)}`
              : filter.agent
                ? `Agent: ${links.nameOf(filter.agent)}`
                : 'One agent session'}
            <button
              type="button"
              aria-label="Show every event"
              title="Show every event"
              onClick={() => links.go?.('activity')}
            >
              <X size={12} />
            </button>
          </span>
        )}
        <Button
          size="sm"
          kind="ghost"
          icon={paused ? <Play size={14} /> : <Pause size={14} />}
          onClick={() => {
            setPaused(!paused);
            if (paused) load();
          }}
        >
          {paused ? 'Resume' : 'Pause'}
        </Button>
      </div>

      {paused && waiting > 0 && (
        <button type="button" className="feed-waiting" onClick={() => (setPaused(false), load())}>
          {waiting} new {waiting === 1 ? 'event' : 'events'} while paused. Show them.
        </button>
      )}

      <Card tight className="feed">
        {empty ? (
          <div className="empty">
            <span className="empty-icon">
              <Radio size={20} />
            </span>
            <span className="t-h3">Nothing to show yet</span>
            <span className="t-small" style={{ maxWidth: 440 }}>
              Vigil sees programs starting, network connections and new startup items once{' '}
              {onLinux ? 'osquery and the Vigil helper are' : 'Santa and osquery are'} installed.
              Everything it sees will show up here as it happens.
            </span>
          </div>
        ) : rows && rows.length === 0 && !canSearchBack ? (
          <span className="t-small feed-none">No events match these filters.</span>
        ) : (
          (rows ?? []).map((v) => (
            <EventRow
              key={v.event.id}
              view={v}
              showBenignJev={scope === 'jev'}
              open={open === v.event.id}
              onToggle={() => setOpen(open === v.event.id ? undefined : v.event.id)}
              links={links}
            />
          ))
        )}
        {(more || canSearchBack) && (
          <div className="row" style={{ justifyContent: 'center', padding: 10, gap: 10 }}>
            {!more && searchedTo !== undefined && (
              <span className="t-small">
                {rows?.length ? 'No more matches' : 'No matches'} since {timeOfDay(searchedTo)}
              </span>
            )}
            <Button size="sm" kind="ghost" onClick={() => void older()}>
              {more ? 'Show older events' : 'Search the day before'}
            </Button>
          </div>
        )}
      </Card>

      <span className="t-small">
        Events stay on this {computer} for {stats?.retentionDays ?? 30} days, except ones an alert
        points to. When you use the AI, it gets a summary with your name and home folder removed,
        never this raw feed.
      </span>
    </div>
  );
}

/** A rule's name from the feed's own matches, so the filter chip needs no rule list. */
function ruleName(rows: EventView[] | undefined, id: string): string {
  for (const r of rows ?? []) {
    const m = r.outcome?.matches.find((x) => x.ruleId === id);
    if (m) return m.ruleName;
  }
  return id;
}

const count = (n: number | undefined) => (n === undefined ? '…' : n.toLocaleString());

function Stat({ label, value, live }: { label: string; value: ReactNode; live?: boolean }) {
  return (
    <div className="stat">
      <span className="t-small">{label}</span>
      <span className="stat-value">
        {live && <span className="live-dot" aria-label="Live" />}
        {value}
      </span>
    </div>
  );
}

const KIND_ICON: Record<EventKind, ReactNode> = {
  'process.exec': <AppWindow size={15} />,
  'process.exit': <AppWindow size={15} />,
  'santa.decision': <ShieldCheck size={15} />,
  'network.connection': <Globe size={15} />,
  'network.listen': <Radio size={15} />,
  file: <FileText size={15} />,
  persistence: <Rocket size={15} />,
  'browser.extension': <Puzzle size={15} />,
  'system.alert': <ShieldAlert size={15} />,
  'agent.tool_request': <Bot size={15} />,
};

/** One line of the feed, opening into the event's fields. Also used for an agent session's events. */
export function EventRow({
  view: { event: e, outcome, label },
  showBenignJev = false,
  open,
  onToggle,
  links,
}: {
  view: EventView;
  /** When viewing the "Screened by Jev" filter, show benign Jev chips too. */
  showBenignJev?: boolean;
  open: boolean;
  onToggle: () => void;
  links: AgentLinks;
}) {
  const detail = eventDetail(e);
  const showChip = label && (label.label !== 'benign' || (showBenignJev && label.by === 'jev'));
  return (
    <div className={`feed-row ${open ? 'open' : ''}`}>
      <button type="button" className="feed-line" onClick={onToggle} aria-expanded={open}>
        <span className="t-small mono feed-time">{timeOfDay(e.ts)}</span>
        <span className="feed-icon">{KIND_ICON[e.kind]}</span>
        <span className="col grow" style={{ gap: 1, minWidth: 0 }}>
          <span className="ellipsis">{describeEvent(e)}</span>
          {detail && <span className="t-small mono ellipsis">{detail}</span>}
        </span>
        {showChip && <LabelChip label={label} />}
        <OutcomeChip outcome={outcome} toolRequest={e.kind === 'agent.tool_request'} />
        {open ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
      </button>
      {open && <EventFields event={e} outcome={outcome} label={label} links={links} />}
    </div>
  );
}

/** A model's hint on an event no rule matched. Hints never act on anything. */
function LabelChip({ label }: { label: EventLabel }) {
  const p = label.probabilities;
  if (label.by === 'jev') {
    const pct = p ? Math.round(p[label.label] * 100) : undefined;
    const tone =
      label.label === 'suspicious' ? 'fair' : label.label === 'unusual' ? 'ai' : undefined;
    const text =
      label.label === 'benign'
        ? pct !== undefined
          ? `Jev · ${pct}% benign`
          : 'Jev · benign'
        : pct !== undefined
          ? `Jev · ${pct}% ${label.label}`
          : `Jev: ${label.label}`;
    return (
      <Chip
        tone={tone}
        title={`${label.reason}${label.durationMs !== undefined ? ` (${label.durationMs} ms)` : ''}\nAdvisory only: no rule matched and nothing was blocked.`}
      >
        {text}
      </Chip>
    );
  }
  const isLocal = label.tier ? label.tier === 'local' : label.score === 0;
  const prefix = isLocal ? 'Local hint' : label.escalated ? 'Cloud (escalated)' : 'Cloud AI';
  const tone = label.label === 'suspicious' ? 'fair' : label.label === 'unusual' ? 'ai' : undefined;
  const word =
    label.label === 'suspicious'
      ? 'looks suspicious'
      : label.label === 'unusual'
        ? 'unusual'
        : 'benign';
  return (
    <Chip
      tone={tone}
      title={`${label.reason}\nAdvisory only: nothing was blocked or allowed because of it.`}
    >
      {prefix}: {word}
    </Chip>
  );
}

function confidenceWord(c: number): string {
  if (c >= 0.75) return 'high confidence';
  if (c >= 0.5) return 'moderate confidence';
  return 'low confidence';
}

/** What the top match did. A tool request is asked about or stopped before it runs. */
const OUTCOME_PREFIX: Record<RuleMode, string> = {
  block: 'Blocked: ',
  alert: 'Alert: ',
  shadow: 'Shadow: ',
  disabled: '',
};
const TOOL_OUTCOME_PREFIX: Record<RuleMode, string> = {
  block: 'Stopped: ',
  alert: 'Asked: ',
  shadow: 'Recorded: ',
  disabled: '',
};

function OutcomeChip({
  outcome,
  toolRequest,
}: {
  outcome: EventOutcome | null;
  toolRequest: boolean;
}) {
  if (!outcome) return <span className="t-small feed-outcome">Not checked</span>;
  const top = outcome.matches[0];
  if (!top) {
    return (
      <span className="t-small feed-outcome">
        {outcome.checked} {outcome.checked === 1 ? 'rule' : 'rules'}, no match
      </span>
    );
  }
  const tone = top.mode === 'block' ? 'poor' : top.mode === 'alert' ? 'fair' : undefined;
  const extra = outcome.matches.length > 1 ? ` +${outcome.matches.length - 1}` : '';
  return (
    <Chip tone={tone} title={matchText(outcome, toolRequest, '\n')}>
      {(toolRequest ? TOOL_OUTCOME_PREFIX : OUTCOME_PREFIX)[top.mode]}
      {top.ruleName}
      {extra}
    </Chip>
  );
}

/** The one line under the headline: which program, or where. */
function eventDetail(e: SensorEvent): string | undefined {
  switch (e.kind) {
    case 'process.exec':
    case 'process.exit':
    case 'santa.decision':
      return e.process.path;
    case 'file':
      return e.process ? `${e.path}  ·  by ${base(e.process.path)}` : e.path;
    case 'network.connection':
    case 'network.listen':
      return e.process?.path;
    case 'persistence':
      return e.program ?? e.path;
    case 'browser.extension':
      return e.extensionId;
    case 'system.alert':
      return e.path;
    case 'agent.tool_request':
      return e.command ?? e.filePath ?? e.url ?? e.mcpServer;
  }
}

const base = (p: string) => p.split('/').filter(Boolean).pop() ?? p;

/** How the hook was answered, from the rules that matched. */
function answerOf(outcome: EventOutcome | null): string {
  const modes = new Set(outcome?.matches.map((m) => m.mode));
  if (modes.has('block')) return 'Stopped: Claude Code did not run it';
  if (modes.has('alert')) return 'Claude Code asked you first';
  return 'Left to Claude Code';
}

/** "the agent itself", "started by the agent", "2 levels under the agent". */
function depthText(t: AgentTag): string {
  if (t.depth === 0) return 'the agent itself';
  return t.depth === 1 ? 'started by the agent' : `${t.depth} levels under the agent`;
}

function EventFields({
  event: e,
  outcome,
  label,
  links,
}: {
  event: SensorEvent;
  outcome: EventOutcome | null;
  label?: EventLabel | undefined;
  links: AgentLinks;
}) {
  const fields: [string, ReactNode][] = [
    ['When', clock(e.ts)],
    ['Seen by', e.source === 'osquery' ? 'osquery' : e.source === 'santa' ? 'Santa' : 'Vigil'],
  ];
  // A tool request's process is the shell it would start, not a real one.
  const p = realProcess(e);
  if (p) {
    fields.push(['Program', <code key="p">{p.path}</code>]);
    fields.push(['Process id', p.pid]);
    if (p.args?.length) fields.push(['Arguments', <code key="a">{p.args.join(' ')}</code>]);
    if (p.parentPath) fields.push(['Started by', <code key="pp">{p.parentPath}</code>]);
    if (p.ancestors?.length) {
      fields.push([
        'Process chain',
        <code key="anc" title="Nearest first">
          {[base(p.path), ...p.ancestors].join(' ← ')}
        </code>,
      ]);
    }
    if (p.agent) {
      fields.push([
        'Agent',
        <span key="ag" className="col" style={{ gap: 2 }}>
          <AgentField id={p.agent.id} session={p.agent.session} links={links} />
          <span className="t-small">This program is {depthText(p.agent)}.</span>
        </span>,
      ]);
    }
    if (p.signing) fields.push(['Signature', signingLabel(p.signing, p.teamId)]);
    if (p.sha256) fields.push(['SHA-256', <code key="h">{p.sha256}</code>]);
    if (p.quarantine?.originUrl)
      fields.push(['Downloaded from', <code key="q">{p.quarantine.originUrl}</code>]);
  }
  if (e.kind === 'network.connection') {
    fields.push([
      'Remote',
      <code key="r">
        {e.remoteHost ? `${e.remoteHost} (${e.remoteAddress})` : e.remoteAddress}
        {e.remotePort ? `:${e.remotePort}` : ''}
      </code>,
    ]);
    fields.push(['Direction', `${e.direction}, ${e.protocol.toUpperCase()}`]);
  }
  if (e.kind === 'file') fields.push(['File', <code key="f">{e.path}</code>]);
  if (e.kind === 'persistence') {
    fields.push(['Item', <code key="i">{e.path}</code>]);
    if (e.programArgs?.length)
      fields.push(['Runs', <code key="r">{e.programArgs.join(' ')}</code>]);
  }
  if (e.kind === 'santa.decision') fields.push(['Santa said', `${e.decision}: ${e.reason}`]);
  const tool = e.kind === 'agent.tool_request';
  if (tool) {
    fields.push(...toolRequestFields(e, links));
    fields.push(['Answer', answerOf(outcome)]);
  }
  fields.push([
    'Rules',
    outcome ? (
      outcome.matches.length ? (
        links.go ? (
          <span key="rules" className="row" style={{ flexWrap: 'wrap', gap: 6 }}>
            {outcome.matches.map((m) => (
              <button
                key={m.ruleId}
                type="button"
                className="more-link"
                title={`Open the rule ${m.ruleName}`}
                onClick={() => links.go?.(`rules/${m.ruleId}`)}
              >
                {matchText({ checked: outcome.checked, matches: [m] }, tool, '')}
              </button>
            ))}
          </span>
        ) : (
          matchText(outcome, tool, ', ')
        )
      ) : (
        `Checked by ${outcome.checked}, none matched`
      )
    ) : (
      'Not checked by any rule'
    ),
  ]);
  if (label) {
    const p = label.probabilities;
    const isLocal = label.tier ? label.tier === 'local' : label.by !== 'jev' && label.score === 0;
    const source =
      label.by === 'jev'
        ? `Jev${label.model ? ` (${label.model})` : ''}`
        : isLocal
          ? `Local model hint${label.model ? ` (${label.model})` : ''}`
          : label.escalated
            ? `Cloud LLM (escalated from uncertain Jev read)${label.model ? ` · ${label.model}` : ''}`
            : `Cloud AI${label.model ? ` (${label.model})` : ''}`;
    const timing =
      label.durationMs !== undefined
        ? label.durationMs < 1000
          ? `${label.durationMs} ms`
          : `${(label.durationMs / 1000).toFixed(1)} s`
        : undefined;
    fields.push([
      label.by === 'jev' ? 'Jev assessment' : 'AI label',
      <div key="ai-label" className="col" style={{ gap: 4 }}>
        <span>
          <strong>{label.label}</strong>
          {' · '}
          {source}
          {label.confidence !== undefined
            ? ` · ${confidenceWord(label.confidence)} (${label.confidence.toFixed(2)})`
            : ''}
          {timing ? ` · ${timing}` : ''}
        </span>
        {p && (
          <span className="t-small mono">
            {label.escalated ? 'Jev initial read: ' : ''}
            Benign {Math.round(p.benign * 100)}% · Unusual {Math.round(p.unusual * 100)}% ·
            Suspicious {Math.round(p.suspicious * 100)}%
          </span>
        )}
        {label.reason && (!p || label.escalated) && <span className="t-small">{label.reason}</span>}
        <span className="t-small muted">
          Advisory only: no rule matched and nothing was blocked.
        </span>
      </div>,
    ]);
  }
  return (
    <dl className="feed-fields">
      {fields.map(([k, v]) => (
        <div key={k} className="contents">
          <dt className="t-small">{k}</dt>
          <dd>{v}</dd>
        </div>
      ))}
    </dl>
  );
}

function signingLabel(s: string, team?: string): string {
  const label =
    {
      apple: 'Apple',
      developer_id: 'Developer ID',
      app_store: 'App Store',
      adhoc: 'Ad hoc (no developer)',
      unsigned: 'Unsigned',
      invalid: 'Invalid signature',
    }[s] ?? s;
  return team ? `${label}, team ${team}` : label;
}

// ---------------------------------------------------------------- what Vigil did

function ActionLog({ go }: { go?: ((route: string) => void) | undefined }) {
  const [actions] = useLive(() => vigil.listActions());
  const toast = useToast();
  return (
    <Card>
      {(actions ?? []).length === 0 && (
        <span className="t-small">Vigil hasn't taken any action yet.</span>
      )}
      {(actions ?? []).map((r) => (
        <div key={r.id} className="row activity-row">
          <StatusMark
            state={
              r.status === 'done'
                ? 'done'
                : r.status === 'pending'
                  ? 'running'
                  : r.status === 'undone'
                    ? 'warn'
                    : 'failed'
            }
            label={r.status}
          />
          <div className="col grow" style={{ gap: 1, minWidth: 0 }}>
            <span className="ellipsis">{describeAction(r.action)}</span>
            <span className="t-small ellipsis">
              {r.reason}
              {actionErrorText(r, sameAlert(actions ?? [], r))
                ? ` · ${actionErrorText(r, sameAlert(actions ?? [], r))}`
                : ''}
            </span>
          </div>
          {r.alertId && go && (
            <button
              type="button"
              className="more-link nowrap"
              title="Open the alert this action answered"
              onClick={() => go(`alerts/${r.alertId}`)}
            >
              Alert
            </button>
          )}
          <Chip tone={r.actor === 'user' ? 'accent' : r.actor === 'ai' ? 'ai' : undefined}>
            {actorLabel(r.actor)}
          </Chip>
          <span className="t-small" style={{ width: 150, textAlign: 'right' }}>
            {clock(r.requestedAt)}
          </span>
          {r.status === 'done' && !r.undoes && UNDOABLE.has(r.action.kind) ? (
            <Button
              size="sm"
              kind="ghost"
              onClick={async () => {
                const out = await vigil.undoAction(r.id);
                toast({
                  text:
                    out.status === 'done'
                      ? `Undone: ${describeAction(r.action)}`
                      : `Couldn’t undo: ${describeAction(r.action)}. It’s still in force.`,
                });
              }}
            >
              Undo
            </Button>
          ) : (
            <span style={{ width: 54 }} />
          )}
        </div>
      ))}
    </Card>
  );
}
