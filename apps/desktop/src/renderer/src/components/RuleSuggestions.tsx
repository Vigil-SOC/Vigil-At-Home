import type { RuleMode } from '@vigil/core';
import { Check, Eye, RefreshCw, Sparkles, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import type { RuleSuggestionView, RuleSuggestionsView } from '../../../shared/ipc';
import { useLive, vigil } from '../api';
import { helperNote, notChangedText, timeAgo } from '../format';
import { draftIsToolRule } from '../rule-modes';
import { ImpactSummary, ReplaySummary } from './RuleEditor';
import { useToast } from './Toasts';
import { Button, Card, Chip, SectionHead, SeverityMark } from './ui';

const KIND: Record<RuleSuggestionView['kind'], string> = {
  new_rule: 'New rule',
  tuning: 'Narrower rule',
  retire: 'Turn down',
};

const RETIRE_TO: Record<NonNullable<RuleSuggestionView['retireTo']>, string> = {
  alert: 'Alert',
  shadow: 'Shadow',
  disabled: 'Off',
};

const PROVIDER_NAME: Record<string, string> = {
  claude: 'Claude',
  codex: 'Codex',
  api: 'Cloud API',
  ollama: 'Ollama',
  jev: 'Jev',
  vigil: 'Vigil',
};

const RECENT_STATUS: Record<RuleSuggestionsView['recent'][number]['status'], string> = {
  approved: 'Accepted',
  rejected: 'Dismissed',
  rejected_by_checks: 'Blocked by checks',
  withdrawn: 'Withdrawn',
};

/** The suggestion to scroll to once Rules shows it. */
let focusOn: string | undefined;
const SHOW = 'vigil-show-suggestion';

/** Open Rules at one suggestion, e.g. from the Lead dog's card in chat. */
export function showSuggestion(id: string): void {
  focusOn = id;
  location.hash = 'rules';
  // Already on Rules, the hash doesn't change; tell the list directly.
  setTimeout(() => window.dispatchEvent(new Event(SHOW)), 0);
}

/**
 * What the AI, or Vigil from the user's own answers, suggested for the rules
 * since the user last looked. Each one was checked and replayed on this Mac's
 * last 14 days; nothing changes until the user accepts it.
 */
export function RuleSuggestions({ go }: { go?: ((route: string) => void) | undefined }) {
  const [view, reload] = useLive(() => vigil.listRuleSuggestions());
  const [reviewing, setReviewing] = useState(false);
  const toast = useToast();
  if (!view) return null;
  const { pending, recent, review } = view;
  const busy = reviewing || review.running === true;

  const reviewNow = async () => {
    setReviewing(true);
    try {
      const v = await vigil.reviewRulesNow();
      const o = v.outcome;
      if (o && !o.ran) {
        const msg =
          o.reason === 'running'
            ? 'A rule review is already running.'
            : o.reason === 'busy'
              ? 'Skipped: the computer is busy right now.'
              : o.reason === 'no_runner'
                ? 'Set up Claude, Codex or a cloud API key in Settings › AI to review rules.'
                : 'Review did not run.';
        toast({ text: msg });
      } else if (o?.ran && !o.ok) {
        toast({
          text: `The review didn’t finish: ${o.error ?? v.review.lastError ?? 'unknown error'}`,
        });
      } else if (o?.ran) {
        const queued = o.queued ?? 0;
        const refused = o.refused ?? 0;
        const refusedNote = refused > 0 ? ` (${refused} refused by checks)` : '';
        toast({
          text:
            queued > 0
              ? `${queued} new suggestion${queued === 1 ? '' : 's'} queued${refusedNote}.`
              : `Reviewed. Nothing to change${refusedNote}.`,
        });
      }
      reload();
    } finally {
      setReviewing(false);
    }
  };

  return (
    <Card>
      <SectionHead
        title="Suggested changes"
        sub={subtitle(review, pending.length)}
        right={
          review.available ? (
            <Button
              size="sm"
              kind="ghost"
              icon={<RefreshCw size={13} className={busy ? 'spin' : undefined} />}
              disabled={busy}
              onClick={() => void reviewNow()}
            >
              {busy ? 'Reviewing…' : 'Review now'}
            </Button>
          ) : (
            go && (
              <Button size="sm" kind="ghost" onClick={() => go('settings/ai')}>
                Open AI settings
              </Button>
            )
          )
        }
      />
      {review.lastError && (
        <span className="t-small warn-text" role="status">
          Last review didn’t finish: {review.lastError}
          {review.lastRunAt ? ` (${timeAgo(review.lastRunAt)})` : ''}.
        </span>
      )}
      {pending.length === 0 ? (
        <span className="t-small">
          {!review.available
            ? review.jevLeadsWeek
              ? `Jev flagged ${review.jevLeadsWeek} unmatched ${review.jevLeadsWeek === 1 ? 'event' : 'events'} in the last 7 days. Add Claude, Codex or a cloud API key in Settings to turn Jev’s leads into rule suggestions.`
              : 'Add Claude, Codex or a cloud API key in Settings for automatic rule suggestions. Jev screens events and pre-ranks leads; a cloud LLM drafts the rules.'
            : (review.lastSummary ??
              'No suggestions waiting. Vigil reviews rules daily, or sooner when Jev spots a high-confidence gap.')}
        </span>
      ) : (
        pending.map((s) => <Suggestion key={s.id} s={s} onDone={reload} />)
      )}
      {recent.length > 0 && (
        <details className="level-rules">
          <summary className="t-small">Recent decisions ({recent.length})</summary>
          <ul>
            {recent.map((r) => (
              <li key={r.id} className="t-small">
                <strong>{r.ruleName}</strong> · {KIND[r.kind]} · {RECENT_STATUS[r.status]} ·{' '}
                {timeAgo(r.at)}
              </li>
            ))}
          </ul>
        </details>
      )}
    </Card>
  );
}

function subtitle(review: RuleSuggestionsView['review'], pending: number): string {
  if (!review.available && pending > 0)
    return 'Checked and replayed on your last 14 days. Nothing changes until you accept.';
  if (!review.available)
    return review.jevLeadsWeek
      ? 'Jev is finding leads, and a cloud LLM (Claude, Codex or API key) is needed to draft rules from them.'
      : 'Needs Claude, Codex or a cloud API key in Settings to draft rule changes.';
  const parts = ['Checked and replayed on your last 14 days. Nothing changes until you accept.'];
  if (review.lastOkAt) parts.push(`Last review ${timeAgo(review.lastOkAt)}.`);
  return parts.join(' ');
}

function providerLabel(provider: string): string {
  return PROVIDER_NAME[provider] ?? provider;
}

function jevCoverageText(s: RuleSuggestionView): { text: string; warn: boolean } | undefined {
  const j = s.jev;
  if (!j || j.checked === 0) return undefined;
  if (s.kind === 'new_rule') {
    if (j.flagged === 0) return undefined;
    const pct =
      j.avgSuspiciousProb !== undefined
        ? ` (avg ${Math.round(j.avgSuspiciousProb * 100)}% suspicious)`
        : '';
    return {
      text: `Jev replay check: catches ${j.flagged} ${j.flagged === 1 ? 'event' : 'events'} Jev flagged${pct}.`,
      warn: false,
    };
  }
  if (j.suspicious > 0) {
    return {
      text: `Jev replay check: ${j.suspicious} of ${j.checked} hidden ${j.checked === 1 ? 'match was' : 'matches were'} rated suspicious by Jev.`,
      warn: true,
    };
  }
  if (j.ratedBenign > 0) {
    const pct = j.avgBenignProb !== undefined ? ` (avg ${Math.round(j.avgBenignProb * 100)}%)` : '';
    return {
      text: `Jev replay check: ${j.ratedBenign} of ${j.checked} hidden ${j.checked === 1 ? 'match was' : 'matches were'} rated benign by Jev${pct}.`,
      warn: false,
    };
  }
  return undefined;
}

function Suggestion({ s, onDone }: { s: RuleSuggestionView; onDone: () => void }) {
  const toast = useToast();
  const [showJson, setShowJson] = useState(false);
  const [focused, setFocused] = useState(false);
  const [busy, setBusy] = useState(false);
  const [askingWhy, setAskingWhy] = useState(false);
  const [note, setNote] = useState('');
  const el = useRef<HTMLDivElement>(null);
  const fromVigil = s.provider === 'vigil';
  const jevLead = s.kind === 'new_rule' && (s.jev?.flagged ?? 0) > 0;
  const jevCov = jevCoverageText(s);

  useEffect(() => {
    const show = () => {
      if (focusOn !== s.id) return;
      focusOn = undefined;
      el.current?.scrollIntoView({ block: 'center', behavior: 'smooth' });
      setFocused(true);
    };
    show();
    window.addEventListener(SHOW, show);
    return () => window.removeEventListener(SHOW, show);
  }, [s.id]);

  const accept = async (mode?: RuleMode) => {
    setBusy(true);
    try {
      const { helper, helperReason } = await vigil.acceptRuleSuggestion(s.id, mode);
      const notChanged = notChangedText(helper, helperReason);
      if (notChanged) {
        // Nothing changed, so the suggestion is still here to accept later.
        toast({ text: `${s.ruleName}: ${notChanged}` });
        onDone();
        return;
      }
      const done =
        s.kind === 'new_rule'
          ? mode === 'shadow'
            ? `${s.ruleName} added in Shadow mode (logging only)`
            : `${s.ruleName} is on, in Alert mode`
          : s.kind === 'retire'
            ? `${s.ruleName} turned down to ${RETIRE_TO[s.retireTo ?? 'shadow']}`
            : `${s.ruleName} updated`;
      toast({ text: `${done}.${helperNote(helper)}` });
      onDone();
    } finally {
      setBusy(false);
    }
  };

  const dismiss = async () => {
    setBusy(true);
    try {
      const trimmed = note.trim();
      await vigil.dismissRuleSuggestion(s.id, trimmed || undefined);
      toast({
        text: fromVigil
          ? 'Dismissed. Vigil won’t ask about this rule again for 30 days.'
          : trimmed
            ? 'Dismissed with your note. The next review will read it.'
            : 'Dismissed. The next review sees that you said no.',
      });
      setAskingWhy(false);
      setNote('');
      onDone();
    } finally {
      setBusy(false);
    }
  };

  const provenance = fromVigil
    ? 'Vigil, from your answers'
    : s.by
      ? `Drafted by ${s.by} (${providerLabel(s.provider)})`
      : jevLead
        ? `Jev lead · ${providerLabel(s.provider)} drafted · Vigil replayed`
        : `${providerLabel(s.provider)} drafted · Vigil replayed`;

  return (
    <div className={`suggestion ${focused ? 'focused' : ''}`} ref={el}>
      <div className="row" style={{ flexWrap: 'wrap' }}>
        <Chip tone={fromVigil ? undefined : 'ai'}>
          {!fromVigil && <Sparkles size={12} />} {KIND[s.kind]}
        </Chip>
        {jevLead && <Chip tone="good">Jev lead</Chip>}
        <span className="t-h3 grow ellipsis">{s.ruleName}</span>
        {s.kind === 'new_rule' && <SeverityMark severity={s.severity as never} />}
        <span className="t-small nowrap">
          {provenance} · {timeAgo(s.createdAt)}
        </span>
      </div>
      <p className="t-small" style={{ margin: 0 }}>
        {s.rationale}
      </p>
      {s.condition && <div className="subject mono">Matches when {s.condition}</div>}
      {s.exclusion && <div className="subject mono">Stop matching when {s.exclusion}</div>}
      {s.kind === 'retire' && (
        <div className="subject">
          {s.retireTo === 'disabled'
            ? 'Turn this rule off.'
            : s.retireTo === 'alert'
              ? 'Alert instead of blocking.'
              : 'Keep recording matches in Shadow, without alerts.'}
        </div>
      )}
      {s.tuning && (
        <span className="t-small">
          On your last 14 days: {s.tuning.hitsBefore} matches before, {s.tuning.hitsAfter} after.
        </span>
      )}
      {jevCov && <span className={`t-small ${jevCov.warn ? 'warn-text' : ''}`}>{jevCov.text}</span>}
      {s.jevReview && (
        <span className={`t-small ${s.jevReview.verdict === 'broad' ? 'warn-text' : 'muted'}`}>
          Jev scope check:{' '}
          {s.jevReview.verdict === 'targeted'
            ? `narrow & targeted (${Math.round(s.jevReview.probability * 100)}%)`
            : s.jevReview.verdict === 'broad'
              ? `potentially broad (${Math.round(s.jevReview.probability * 100)}%)`
              : 'unclear scope'}
          {s.jevReview.durationMs !== undefined ? ` · ${s.jevReview.durationMs} ms` : ''} · advisory
        </span>
      )}
      {s.impact && s.kind !== 'new_rule' && <ImpactSummary impact={s.impact} />}
      {s.kind !== 'tuning' && s.replay && (
        <ReplaySummary
          replay={s.replay}
          toolRule={s.ruleJson ? draftIsToolRule(s.ruleJson) : false}
        />
      )}
      {s.evidence.length > 0 && (
        <ul className="t-small evidence">
          {s.evidence.slice(0, 5).map((e) => (
            <li key={e}>{e}</li>
          ))}
        </ul>
      )}
      {s.warnings.map((w) => (
        <span key={w} className="t-small warn-text">
          {w}
        </span>
      ))}
      {showJson && s.ruleJson && <pre className="rule-json">{s.ruleJson}</pre>}
      {askingWhy ? (
        <form
          className="row"
          style={{ flexWrap: 'wrap', gap: 6 }}
          onSubmit={(e) => {
            e.preventDefault();
            void dismiss();
          }}
        >
          <input
            className="input grow"
            type="text"
            maxLength={500}
            autoFocus
            placeholder="Why not? (optional — helps the next review)"
            aria-label="Reason for dismissing"
            value={note}
            disabled={busy}
            onChange={(e) => setNote(e.target.value)}
          />
          <Button type="submit" size="sm" kind="primary" disabled={busy}>
            Dismiss
          </Button>
          <Button
            type="button"
            size="sm"
            kind="ghost"
            disabled={busy}
            onClick={() => {
              setAskingWhy(false);
              setNote('');
            }}
          >
            Cancel
          </Button>
        </form>
      ) : (
        <div className="row" style={{ flexWrap: 'wrap' }}>
          <Button
            kind="primary"
            size="sm"
            disabled={busy}
            icon={<Check size={14} />}
            onClick={() => void accept()}
          >
            {s.kind === 'new_rule'
              ? 'Turn on (Alert)'
              : s.kind === 'retire'
                ? 'Turn down'
                : 'Apply'}
          </Button>
          {s.kind === 'new_rule' && (
            <Button
              size="sm"
              kind="ghost"
              disabled={busy}
              icon={<Eye size={14} />}
              title="Add this rule in Shadow mode first: it only logs matches in Activity and never alerts."
              onClick={() => void accept('shadow')}
            >
              Try in Shadow
            </Button>
          )}
          <Button
            size="sm"
            kind="ghost"
            disabled={busy}
            icon={<X size={14} />}
            onClick={() => (fromVigil ? void dismiss() : setAskingWhy(true))}
          >
            Dismiss
          </Button>
          {s.ruleJson && (
            <Button size="sm" kind="ghost" onClick={() => setShowJson(!showJson)}>
              {showJson ? 'Hide rule' : 'Show rule'}
            </Button>
          )}
        </div>
      )}
    </div>
  );
}
