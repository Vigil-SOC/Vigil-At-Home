import {
  ChevronRight,
  CircleCheck,
  Copy,
  Eye,
  History as HistoryIcon,
  TriangleAlert,
} from 'lucide-react';
import { useState } from 'react';
import { useClock, useLive, vigil } from '../api';
import { homeMood } from '../components/AskScout';
import { NeedsYouLine, needsRows, NoticedList, pileLine, WatchLine } from '../components/Attention';
import { CloseOldAgentAlerts } from '../components/BulkClose';
import { Dog } from '../components/Dog';
import { NotebookSheet } from '../components/Notebook';
import { useToast } from '../components/Toasts';
import {
  BlockedChip,
  Card,
  LevelPill,
  SectionHead,
  SeverityMark,
  StatusMark,
} from '../components/ui';
import { timeAgo } from '../format';
import { isNoticed, needsDecision } from '../../../shared/attention';
import { LEVEL_RULES } from '../../../shared/levels';
import { protectionLeft } from '../../../shared/setup';
import type { SensorView } from '../../../shared/ipc';
import {
  diaryLines,
  dogLabel,
  foundLines,
  pileWords,
  SCOUT_PILE_MIN,
  type PackView,
} from '../../../shared/pack';
import { leadChat } from '../lead-chat';
import { PageHead } from './AppShell';
import { usePack } from './Pack';
import { computer } from '../platform';

const levelSentence = {
  good: 'Protection is on.',
  fair: 'Protection is only partly on.',
  poor: 'Protection has stopped.',
};

/** "Santa, osquery and the Vigil helper", from the layers this computer has. */
export function layerNames(names: string[]): string {
  const n = names.map((x) => (x === 'Vigil helper' ? 'the Vigil helper' : x));
  return n.length < 2 ? (n[0] ?? 'its layers') : `${n.slice(0, -1).join(', ')} and ${n.at(-1)}`;
}

export function HomeView({ go }: { go: (r: string) => void }) {
  useClock();
  const [status] = useLive(() => vigil.getStatus());
  const [alerts] = useLive(() => vigil.listAlerts('open'));
  // The startup check: blocks that are dangerous or forgotten (main/in-force.ts).
  const [inForce] = useLive(() => vigil.getInForce());
  const [setup] = useLive(() => vigil.getSetup());
  // The shell's banner covers setup that was never finished; this covers finishing early.
  const setupLeft = setup?.finished ? protectionLeft(setup.steps) : [];
  const allNeeds = needsRows((alerts ?? []).filter(needsDecision));
  const [pack] = usePack({ settings: false });
  const lead = pack?.dogs.find((d) => d.role === 'lead');
  // The biggest pile gets Scout's card instead of a row, but ONLY when Scout
  // can actually render; while Pack is still loading, keep it as a normal row.
  const candidatePile = allNeeds.reduce<(typeof allNeeds)[number] | undefined>(
    (best, r) =>
      (r.count ?? 0) >= SCOUT_PILE_MIN && (r.count ?? 0) > (best?.count ?? 0) ? r : best,
    undefined,
  );
  const bigPile = lead && pack ? candidatePile : undefined;
  const needs = bigPile ? allNeeds.filter((r) => r !== bigPile) : allNeeds;
  const noticed = (alerts ?? []).filter(isNoticed);
  const allRunning = !!status && status.sensors.every((s) => s.state === 'ok');
  // Ears up for a decision, or for protection that has stopped; a layer that
  // was never installed is the status line's to explain, not a reason to fret.
  const showLayers = () => {
    const el = document.getElementById('home-layers') as HTMLDetailsElement | null;
    if (!el) return;
    el.open = true;
    el.scrollIntoView({ behavior: 'smooth', block: 'center' });
  };
  const approvals = pack?.approvals ?? [];
  // By role, never by name: the Lead dog can name a dog, so a name is model text.
  const helperLabel = (id: string) => {
    const dog = pack?.dogs.find((d) => d.id === id);
    return dog ? dogLabel(dog, pack?.voice) : 'A helper';
  };
  const needsYou = (status?.needsYou ?? 0) + approvals.length;
  const scout = homeMood(pack, !!status && (needsYou > 0 || status.level === 'poor'));

  return (
    <div className="page">
      <PageHead
        title="Home"
        purpose={`How your ${computer} is doing, and anything that needs your decision.`}
      />

      {status && (
        <Card>
          <div className="home-status">
            <LevelPill level={status.level} />
            <span className="t-h2">
              {levelSentence[status.level]}
              {needsYou === 0 && ' Nothing needs you.'}
            </span>
            {lead && (
              <button
                type="button"
                className="home-scout"
                title={`${lead.name}: ${scout.says}. Ask ${lead.name}`}
                aria-label={`Ask ${lead.name}`}
                onClick={leadChat.open}
              >
                <Dog breed={lead.breed} mood={scout.mood} size={96} />
              </button>
            )}
          </div>
          {needsYou > 0 && <NeedsYouLine count={needsYou} />}
          <div className="row spread" style={{ flexWrap: 'wrap' }}>
            <WatchLine watch={status.watch} />
            <button
              type="button"
              className="btn sm ghost"
              title="Everything Vigil blocked, paused or closed in the last 30 days"
              onClick={() => go('history')}
            >
              <HistoryIcon size={14} aria-hidden />
              See what Vigil handled
              <ChevronRight size={14} aria-hidden />
            </button>
          </div>
          {status.jev && (
            <div className="row spread" style={{ flexWrap: 'wrap', gap: 8 }}>
              <span className="t-small watch-line">
                {status.jev.lastError && status.jev.eventsToday === 0 ? (
                  <>Jev isn’t answering right now ({status.jev.lastError}).</>
                ) : status.jev.eventsToday > 0 ? (
                  <>
                    Jev screened {status.jev.eventsToday.toLocaleString()}{' '}
                    {status.jev.eventsToday === 1 ? 'unmatched event' : 'unmatched events'} today
                    {status.jev.flaggedToday > 0
                      ? ` · ${status.jev.flaggedToday} stood out`
                      : ' · all routine'}
                    {status.jev.medianMs !== undefined
                      ? ` · median ${status.jev.medianMs < 1000 ? `${status.jev.medianMs} ms` : `${(status.jev.medianMs / 1000).toFixed(1)} s`}`
                      : ''}
                    {status.jev.costTodayUsd > 0
                      ? ` · ${status.jev.costTodayUsd < 0.005 ? '<$0.01' : `$${status.jev.costTodayUsd.toFixed(2)}`}`
                      : ''}
                    {status.jev.lastAt ? ` · latest ${timeAgo(status.jev.lastAt)}` : ''}
                  </>
                ) : (
                  <>Jev is on and waiting for unmatched events to screen.</>
                )}
              </span>
              <button
                type="button"
                className="btn sm ghost"
                onClick={() =>
                  go(
                    status.jev!.lastError && status.jev!.eventsToday === 0
                      ? 'settings/ai'
                      : status.jev!.flaggedToday > 0
                        ? 'activity/flagged'
                        : 'activity/jev',
                  )
                }
              >
                {status.jev.lastError && status.jev.eventsToday === 0
                  ? 'Check AI settings'
                  : status.jev.flaggedToday > 0
                    ? 'See flagged events'
                    : 'See Jev in Activity'}
                <ChevronRight size={14} aria-hidden />
              </button>
            </div>
          )}
          {(status.pendingSuggestions ?? 0) > 0 && (
            <div className="row spread home-why" style={{ flexWrap: 'wrap', gap: 8 }} role="status">
              <span className="t-small">
                {status.pendingSuggestions}{' '}
                {status.pendingSuggestions === 1
                  ? 'suggested rule change is'
                  : 'suggested rule changes are'}{' '}
                waiting for your review. Nothing changes until you accept.
              </span>
              <button type="button" className="btn sm ghost" onClick={() => go('rules')}>
                Review rules
                <ChevronRight size={14} aria-hidden />
              </button>
            </div>
          )}
          {status.reasons.length > 0 && (
            // One line: the Protection card below lists every layer, so the list isn't repeated here.
            <div className="row wrap home-why" style={{ gap: 8 }}>
              <span>
                {status.reasons[0]}
                {status.reasons.length > 1 && ` and ${status.reasons.length - 1} more`}.
              </span>
              <button type="button" className="btn sm ghost" onClick={showLayers}>
                See the layers
              </button>
            </div>
          )}
          <details className="level-rules">
            <summary>How is this worked out?</summary>
            <ul>
              {(['poor', 'fair', 'good'] as const).map((l) => (
                <li key={l} className={l === status.level ? 'current' : ''}>
                  <LevelPill level={l} small /> {LEVEL_RULES[l]}
                </li>
              ))}
            </ul>
            <p className="t-small">
              The level is only about protection: {layerNames(status.sensors.map((s) => s.name))}.
              Alerts waiting on you are counted separately, so they never make protection look
              broken.
            </p>
          </details>
          {setupLeft.length > 0 && (
            <div className="row wrap home-why" style={{ gap: 8 }} role="status">
              <span>
                Setup has {setupLeft.length === 1 ? 'a step' : `${setupLeft.length} steps`} left:{' '}
                {setupLeft.map((s) => s.title).join(', ')}.
              </span>
              <button type="button" className="btn sm ghost" onClick={() => go('setup')}>
                Continue setup
              </button>
            </div>
          )}
          {status.aiOff && (
            <div className="row" style={{ flexWrap: 'wrap', gap: 8 }} role="status">
              <span className="t-small grow">{status.aiOff}.</span>
              <button type="button" className="btn sm ghost" onClick={() => go('settings/ai')}>
                Open AI settings
              </button>
            </div>
          )}
          {inForce?.check && (
            <div className="attn poor" role="status">
              <TriangleAlert size={17} />
              <span className="grow">{inForce.check.message}</span>
              <button type="button" className="btn sm" onClick={() => go('in-force')}>
                Review and release
              </button>
            </div>
          )}
          {status.dryRun && (
            <div className="attn fair">
              <TriangleAlert size={17} />
              <span>
                Blocks are simulated until the Vigil helper is installed. Vigil logs what it would
                have done.
              </span>
            </div>
          )}
        </Card>
      )}

      {(needs.length > 0 || bigPile || approvals.length > 0) && (
        <Card>
          <SectionHead title="Needs you" sub="Waiting on your decision, newest first" />
          {bigPile && lead && pack && (
            <div className="scout-pile">
              <Dog breed={lead.breed} mood="waiting" size={64} className="still" />
              <div className="col grow" style={{ gap: 6, minWidth: 0 }}>
                <span className="t-small">
                  <b>{lead.name}:</b>{' '}
                  {pileWords(
                    {
                      who: bigPile.who ?? 'One program',
                      title: bigPile.title,
                      count: bigPile.count!,
                    },
                    pack.voice,
                  )}
                </span>
                <span className="row wrap" style={{ gap: 8 }}>
                  <button
                    type="button"
                    className="btn sm primary"
                    onClick={() => go(`alerts/${bigPile.id}`)}
                  >
                    Look at all {bigPile.count}
                  </button>
                  <SeverityMark severity={bigPile.severity} />
                  <span className="t-small nowrap">latest {timeAgo(bigPile.at)}</span>
                </span>
              </div>
            </div>
          )}
          <div className="list">
            {approvals.map((a) => (
              <button key={a.id} type="button" className="list-row" onClick={() => go('pack')}>
                <span className="grow clamp-2 t-h3">
                  {helperLabel(a.dogId)} wants to use {a.toolTitle}
                </span>
                <span className="t-small nowrap">{timeAgo(a.at)}</span>
              </button>
            ))}
            {needs.slice(0, 6).map((r) => (
              <button
                key={r.id}
                type="button"
                className="list-row"
                onClick={() => go(`alerts/${r.id}`)}
              >
                <SeverityMark severity={r.severity} />
                <span className="grow col" style={{ gap: 2 }}>
                  <span className="clamp-2 t-h3" title={r.title}>
                    {r.title}
                  </span>
                  {pileLine(r) && <span className="t-small">{pileLine(r)}</span>}
                </span>
                {r.blocked && <BlockedChip simulated={r.simulated} />}
                <span className="t-small nowrap">{timeAgo(r.at)}</span>
              </button>
            ))}
          </div>
          {needs.length > 6 && (
            <button type="button" className="btn sm ghost" onClick={() => go('alerts')}>
              All {allNeeds.length}
            </button>
          )}
          <CloseOldAgentAlerts />
        </Card>
      )}

      {pack && <PackDiary pack={pack} />}

      <Card>
        <SectionHead title="Protection" sub="The layers that watch and block" />
        <details id="home-layers" className="layers" open={!allRunning}>
          <summary className="row t-small">
            {allRunning ? (
              <>
                <CircleCheck size={16} color="var(--good)" /> All {status?.sensors.length} layers
                are running.
              </>
            ) : (
              'Layers'
            )}
          </summary>
          <div className="col">
            {status?.sensors.map((s) => (
              <div key={s.id} className="row">
                <StatusMark
                  state={s.state === 'ok' ? 'done' : s.state === 'down' ? 'failed' : 'warn'}
                  label={s.state.replace('_', ' ')}
                />
                <div className="col grow" style={{ gap: 0 }}>
                  <span className="t-h3">{s.name}</span>
                  <span className="t-small">{s.detail}</span>
                </div>
                <span className="col" style={{ gap: 0, alignItems: 'flex-end' }}>
                  <span className="t-small">
                    {
                      {
                        ok: 'Running',
                        degraded: 'Needs attention',
                        down: 'Stopped',
                        not_installed: 'Not installed',
                      }[s.state]
                    }
                  </span>
                  {s.note && (
                    <span className="t-small" style={{ color: 'var(--tx3)', textAlign: 'right' }}>
                      {s.note}
                    </span>
                  )}
                  {s.lastRefusal && (
                    <span className="t-small" style={{ color: 'var(--tx3)', textAlign: 'right' }}>
                      {s.lastRefusal.reason === 'handshake_failed'
                        ? 'A secure connection to Santa’s sync port failed'
                        : 'A connection without Vigil’s certificate was refused'}{' '}
                      at {new Date(s.lastRefusal.at).toLocaleTimeString()}
                    </span>
                  )}
                  {s.compatUntil !== undefined && (
                    <span className="t-small" style={{ color: 'var(--tx3)', textAlign: 'right' }}>
                      Santa syncs without its certificate until{' '}
                      {new Date(s.compatUntil).toLocaleDateString()}, or until it first uses it
                    </span>
                  )}
                  {s.helperVersion && <HelperVersionLine v={s.helperVersion} />}
                  {s.repair === 'santa-sync' && <RepairSantaSync go={go} />}
                  {(s.state === 'not_installed' || s.state === 'down') &&
                    !(s.id === 'helper' && status.helperInstallable) && (
                      <button
                        type="button"
                        className="btn sm"
                        title="Setup shows the commands and checks the result"
                        onClick={() => go('setup')}
                      >
                        {s.state === 'down' ? 'How to restart' : 'Set up'}
                      </button>
                    )}
                  {s.id === 'helper' &&
                    (s.state !== 'ok' || status.helperOutdated) &&
                    status.helperInstallable && (
                      <InstallHelper
                        kind={
                          status.helperOutdated
                            ? 'update'
                            : s.state === 'down'
                              ? 'reinstall'
                              : 'install'
                        }
                      />
                    )}
                </span>
              </div>
            ))}
          </div>
        </details>
      </Card>

      {status && noticed.length > 0 && status.alertView === 'more' && (
        <Card>
          <NoticedList
            alerts={noticed}
            total={status.noticed}
            clearable={status.noticedClearable}
            view="more"
            open={(id) => go(`alerts/${id}`)}
            limit={8}
          />
        </Card>
      )}
      {status && noticed.length > 0 && status.alertView === 'less' && (
        <button type="button" className="row t-small noticed-hint" onClick={() => go('history')}>
          <Eye size={14} />
          Vigil also noticed {status.noticed === 1 ? 'one thing' : `${status.noticed} things`},
          usually you or an AI agent you’re running. Nothing was blocked. See History.
        </button>
      )}
    </div>
  );
}

/** Which helper runs next to the one this app ships; the row's note says why an update failed. */
function HelperVersionLine({ v }: { v: NonNullable<SensorView['helperVersion']> }) {
  const installed = v.installedAt !== null ? new Date(v.installedAt).toLocaleDateString() : null;
  const running = v.running
    ? `Running ${v.running}${installed ? `, installed ${installed}` : ''}`
    : `Running a build from before helpers reported their version${installed ? `, installed ${installed}` : ''}`;
  return (
    <span className="t-small" style={{ color: 'var(--tx3)', textAlign: 'right' }}>
      {running}. {v.updatePending ? `This app ships ${v.bundled}.` : 'It matches this app.'}
    </span>
  );
}

/** Installs or updates the helper through the system's own password dialog. */
function InstallHelper({ kind }: { kind: 'install' | 'reinstall' | 'update' }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ text: string; command?: string } | null>(null);
  const toast = useToast();
  const run = async () => {
    setBusy(true);
    setError(null);
    const r = await vigil.installHelper();
    setBusy(false);
    if (!r.ok && r.error !== 'cancelled') {
      setError({ text: r.error ?? 'Install failed', ...(r.command ? { command: r.command } : {}) });
    }
  };
  return (
    <>
      <button
        type="button"
        className="btn sm"
        disabled={busy}
        title={
          kind === 'update'
            ? 'This version of Vigil ships a newer helper. Your password is asked once.'
            : 'Your password is asked once'
        }
        onClick={() => void run()}
      >
        {busy
          ? kind === 'update'
            ? 'Updating…'
            : 'Installing…'
          : { install: 'Install helper', reinstall: 'Reinstall helper', update: 'Update helper' }[
              kind
            ]}
      </button>
      {error && (
        <span
          className="t-small"
          role="alert"
          style={{ color: 'var(--poor)', textAlign: 'right', maxWidth: 360 }}
        >
          {error.text}
        </span>
      )}
      {error?.command && (
        <button
          type="button"
          className="btn sm ghost"
          title={error.command}
          onClick={async () => {
            await navigator.clipboard.writeText(error.command!);
            toast({ text: 'Copied. Paste it into a terminal; it asks for your password.' });
          }}
        >
          <Copy size={14} /> Copy terminal command
        </button>
      )}
    </>
  );
}

/**
 * When Santa's syncs fail: the helper issues Santa a new sync certificate and
 * takes Santa without one until it presents it, which asks for the admin
 * password. If Santa's profile predates the certificate, Setup then offers it.
 */
function RepairSantaSync({ go }: { go: (r: string) => void }) {
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = async () => {
    setBusy(true);
    setError(null);
    const r = await vigil.repairSantaSync();
    setBusy(false);
    if (r.ok) setDone(true);
    else if (r.error !== 'cancelled') setError(r.error ?? 'Repair failed');
  };
  if (done)
    return (
      <span className="t-small" style={{ textAlign: 'right' }}>
        Repaired. If Santa still can’t sync,{' '}
        <button type="button" className="btn sm ghost" onClick={() => go('settings')}>
          reinstall its profile
        </button>
      </span>
    );
  return (
    <>
      <button
        type="button"
        className="btn sm"
        disabled={busy}
        title="Gives Santa a new sync certificate. Your password is asked once."
        onClick={() => void run()}
      >
        {busy ? 'Repairing…' : 'Repair'}
      </button>
      {error && (
        <span className="t-small" style={{ color: 'var(--poor)', textAlign: 'right' }}>
          {error}
        </span>
      )}
    </>
  );
}

/**
 * What the pack did today, one line per dog that worked, each opening that
 * dog's notebook. Counted from the notebooks; the wording is fixed, not AI.
 */
function PackDiary({ pack }: { pack: PackView }) {
  const [open, setOpen] = useState<string | undefined>();
  const lines = diaryLines(pack.dogs, pack.today, pack.voice);
  // A pack dog's medium or high findings today: one quiet line, never an alert.
  const found = foundLines(pack.dogs, startOfToday(), pack.voice);
  if (lines.length === 0 && found.length === 0) return null;
  const dog = (id: string) => pack.dogs.find((d) => d.id === id);
  const shown = open ? dog(open) : undefined;
  return (
    <Card className="pack-diary">
      <span className="t-label">{pack.voice === 'plain' ? 'Today' : 'Today the pack'}</span>
      <ul>
        {lines.map((l) => {
          const d = dog(l.dog)!;
          return (
            <li key={l.dog}>
              <button
                type="button"
                className="pack-diary-line"
                title="Open this notebook"
                onClick={() => setOpen(l.dog)}
              >
                <Dog breed={d.breed} mood="idle" size={28} className="still" />
                <span className="t-small">
                  {l.text}
                  {l.failed > 0 && <span className="muted"> ({l.failed} didn’t finish)</span>}
                </span>
              </button>
            </li>
          );
        })}
        {found.map((l) => {
          const d = dog(l.dog)!;
          return (
            <li key={`found-${l.dog}`}>
              <button
                type="button"
                className="pack-diary-line"
                title="Open this notebook"
                onClick={() => setOpen(l.dog)}
              >
                <Dog breed={d.breed} mood="idle" size={28} className="still" />
                <span className="t-small">{l.text}</span>
              </button>
            </li>
          );
        })}
      </ul>
      {shown && (
        <NotebookSheet
          title={`${shown.name}’s notebook`}
          filter={{ dog: shown.id }}
          onClose={() => setOpen(undefined)}
        />
      )}
    </Card>
  );
}

function startOfToday(): number {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}
