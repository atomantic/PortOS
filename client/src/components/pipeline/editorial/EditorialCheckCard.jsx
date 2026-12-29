/**
 * One catalog row in the Editorial Checks page (#1285): a registered editorial
 * check with its enable toggle, kind/severity badges, and an expandable config
 * form built from the check's `configFields` render descriptors.
 *
 * Presentational — all persistence is lifted to PipelineEditorialChecks:
 *   onToggle(checkId, nextEnabled)            → optimistic enable/disable PATCH
 *   onConfigSave(checkId, nextConfig)         → PATCH the global config blob (Promise)
 *   onSeveritySave(checkId, severity|null)    → PATCH the per-check severity override
 *                                               (#1596); `null` clears it back to the
 *                                               registry default. Optional — the
 *                                               selector only renders when wired.
 *   onSeriesConfigSave(checkId, patch)        → merge a PARTIAL per-series override
 *                                               ({ [key]: value }) for this check (#1591);
 *                                               pass `null` to clear the whole override.
 *                                               Sending only the changed key (not the
 *                                               whole config) lets the page compose rapid
 *                                               multi-field edits without dropping one.
 * The card only owns the in-progress *input* draft; committed values come back
 * down through `check.config` (global) and `seriesConfig` (the selected series'
 * override for this check, when a series is selected).
 */
import { memo, useRef, useState } from 'react';
import { ChevronDown, ChevronRight, Loader2, Pencil, Sliders, Trash2 } from '../../icons';
import ToggleSwitch from '../../ToggleSwitch';
import ConfirmButtonPair from '../../ui/ConfirmButtonPair';
import CheckKindBadge from './CheckKindBadge';
import useBaselineDraft from '../../../hooks/useBaselineDraft';
import { SEVERITY_BADGE_CLASSES, checkMaturity, scopeLabel } from '../../../lib/editorialChecks';
import { commitOnEnter } from '../../../lib/a11yKeyboard';

const SEVERITY_LEVELS = ['high', 'medium', 'low'];

// Maturity badge styling (#1629) — the trust signal for a check, derived from its
// findings group. `new`/`unproven` are muted (don't trust the rate yet); `noisy`
// borrows the warning token (deprioritize/mute it); `reliable` the success token.
const MATURITY_BADGE = {
  new: { label: 'untested', className: 'border-port-border text-port-text-muted', title: 'No findings yet — trust unknown' },
  unproven: { label: 'unproven', className: 'border-port-border text-port-text-muted', title: 'Too few findings to judge signal quality yet' },
  noisy: { label: 'noisy', className: 'border-port-warning/40 text-port-warning', title: 'You dismiss most of this check\'s findings — consider deprioritizing or muting' },
  reliable: { label: 'reliable', className: 'border-port-success/40 text-port-success', title: 'Proven sample the user mostly keeps' },
};

const pct = (rate) => `${Math.round((rate || 0) * 100)}%`;

// Compact per-check quality strip (#1629): findings count, dismissal rate, and
// false-positive rate plus a maturity badge, so a user can tell a high-signal
// check from a brand-new/noisy one without leaving the catalog. `stats` is the
// findings group for this check (per the selected series) or null when none.
// While `pending` (the series' findings are still loading) we render a neutral
// placeholder instead — `stats` would otherwise reflect the *previous* series'
// findings (or the initial empty array on a preselected series), making the
// badge claim stale counts or a misleading "untested".
function CheckMaturityStrip({ stats, pending = false }) {
  if (pending) {
    return (
      <div className="border-t border-port-border/60 pt-2 text-[10px] text-port-text-muted">
        Loading findings…
      </div>
    );
  }
  const { findings, dismissalRate, falsePositiveRate, level } = checkMaturity(stats);
  const badge = MATURITY_BADGE[level] || MATURITY_BADGE.new;
  return (
    <div className="flex flex-wrap items-center gap-x-2 gap-y-1 border-t border-port-border/60 pt-2 text-[10px] text-port-text-muted">
      <span
        className={`inline-flex items-center rounded border px-1.5 py-0.5 uppercase tracking-wide ${badge.className}`}
        title={badge.title}
      >
        {badge.label}
      </span>
      {findings > 0 ? (
        <>
          <span title="Findings this check has produced for the selected series">
            {findings} finding{findings === 1 ? '' : 's'}
          </span>
          <span aria-hidden="true">·</span>
          <span
            className={level === 'noisy' ? 'text-port-warning' : undefined}
            title="Share of this check's findings the user dismissed (drives the noisy badge)"
          >
            {pct(dismissalRate)} dismissed
          </span>
          <span aria-hidden="true">·</span>
          <span title="Share of this check's findings flagged false-positive (a subset of dismissals)">
            {pct(falsePositiveRate)} FP
          </span>
        </>
      ) : (
        <span>No findings yet for this series</span>
      )}
    </div>
  );
}

// The draft stays on screen while the page saves it, then follows the saved value.
function ConfigField({ checkId, field, context, value, disabled, onCommit }) {
  const inputId = `cfg-${checkId}-${field.key}`;
  const { draft: { value: draft }, setDraft: setFields } = useBaselineDraft({ value });
  const setDraft = (next) => setFields({ value: next });

  if (field.type === 'boolean') {
    return (
      <div className="flex items-center justify-between gap-3">
        <label htmlFor={inputId} className="text-xs text-port-text">{field.label}<span className="sr-only"> for {context}</span></label>
        <ToggleSwitch
          size="sm"
          enabled={!!draft}
          disabled={disabled}
          id={inputId}
          onChange={() => { const next = !draft; setDraft(next); onCommit(field.key, next); }}
        />
      </div>
    );
  }

  const commit = () => {
    let next = draft;
    if (field.type === 'number') {
      next = Number(draft);
      if (!Number.isFinite(next)) { setDraft(value); return; }
      if (typeof field.min === 'number') next = Math.max(field.min, next);
      if (typeof field.max === 'number') next = Math.min(field.max, next);
      setDraft(next);
    }
    if (next !== value) onCommit(field.key, next);
  };

  return (
    <div className="flex flex-col gap-1">
      <label htmlFor={inputId} className="text-xs text-port-text">{field.label}<span className="sr-only"> for {context}</span></label>
      <input
        id={inputId}
        type={field.type === 'number' ? 'number' : 'text'}
        value={draft ?? ''}
        min={field.min}
        max={field.max}
        step={field.step}
        disabled={disabled}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={commitOnEnter}
        className="w-full rounded border border-port-border bg-port-bg px-2 py-1 text-sm text-port-text focus:border-port-accent focus:outline-hidden disabled:opacity-50"
      />
      {field.help ? <p className="text-[11px] text-port-text-muted">{field.help}</p> : null}
    </div>
  );
}

function EditorialCheckCard({
  check, saving = false, onToggle, onConfigSave, onSeveritySave, onEdit, onDelete,
  seriesId = '', seriesConfig = null, seriesSaving = false, seriesResetNonce = 0, onSeriesConfigSave,
  stats = null, statsPending = false, idScope = '',
}) {
  const [expanded, setExpanded] = useState(false);
  // Base for this card's DOM ids. A dual-scope check (#1628) is fanned into more
  // than one catalog section, so deriving ids from `check.id` alone would render
  // duplicate `sev-`/`cfg-` ids (breaking every `htmlFor`/`id` pairing). The
  // section scope makes each fanned copy's ids unique; single-scope cards (no
  // `idScope`) keep their original ids. The API callbacks still use `check.id`.
  const domBase = idScope ? `${idScope}-${check.id}` : check.id;
  const rowLabel = idScope ? `${check.label} (${scopeLabel(idScope)})` : check.label;
  const disclosureRef = useRef(null);
  const [seriesExpanded, setSeriesExpanded] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const deleteTriggerRef = useRef(null);
  const hasConfig = Array.isArray(check.configFields) && check.configFields.length > 0;
  const isCustom = !!check.isCustom;
  // Effective severity (#1596): the stored override or the registry default.
  // `severityOverride` is the raw stored level (null when defaulting), so the
  // selector can show "Default" distinctly from a level pinned to that value.
  const effectiveSeverity = check.severity || check.severityDefault;
  const canSetSeverity = typeof onSeveritySave === 'function';
  // A per-series override panel is only meaningful when a series is selected, the
  // check is tunable, and the parent wired a save handler (#1591).
  const canOverride = hasConfig && !!seriesId && typeof onSeriesConfigSave === 'function';
  const hasSeriesOverride = !!seriesConfig && Object.keys(seriesConfig).length > 0;

  return (
    <div
      role="group"
      aria-label={rowLabel}
      onKeyDown={(event) => {
        if (event.key !== 'Escape' || !expanded || event.defaultPrevented) return;
        event.preventDefault();
        event.stopPropagation();
        disclosureRef.current?.focus();
        setExpanded(false);
        setConfirmDelete(false);
      }}
    >
      <div className="flex min-h-10 items-center gap-2 py-1">
        <button
          type="button"
          ref={disclosureRef}
          aria-label={`Details for ${rowLabel}`}
          aria-expanded={expanded}
          aria-controls={`details-${domBase}`}
          aria-describedby={`badges-${domBase}`}
          onClick={() => { setExpanded((open) => !open); setConfirmDelete(false); }}
          className="flex min-w-0 flex-1 items-center gap-1 rounded text-left hover:text-port-accent pointer-coarse:min-h-11"
        >
          {expanded ? <ChevronDown size={14} className="shrink-0" /> : <ChevronRight size={14} className="shrink-0" />}
          <span className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5">
            <span className="min-w-0 wrap-anywhere text-sm font-medium">{check.label}</span>
            <span id={`badges-${domBase}`} className="inline-flex flex-wrap items-center gap-1">
              <CheckKindBadge kind={check.kind} />
              <span
                className={`text-[10px] px-1.5 py-0.5 rounded ${SEVERITY_BADGE_CLASSES[effectiveSeverity] || SEVERITY_BADGE_CLASSES.low}`}
                title={check.severityOverride ? `Overridden — default is ${check.severityDefault}` : 'Default severity'}
              >
                {effectiveSeverity}{check.severityOverride ? '*' : ''}
              </span>
              {isCustom ? (
                <span className="text-[10px] uppercase tracking-wide px-1.5 py-0.5 rounded border border-port-success/30 bg-port-success/15 text-port-success">
                  custom
                </span>
              ) : null}
            </span>
          </span>
        </button>
        <div className="flex items-center gap-2 shrink-0">
          {saving ? (
            <span role="status" className="inline-flex items-center">
              <Loader2 size={14} aria-hidden="true" className="animate-spin text-port-text-muted" />
              <span className="sr-only">Saving…</span>
            </span>
          ) : null}
          <ToggleSwitch
            size="sm"
            enabled={check.enabled}
            disabled={saving}
            ariaLabel={`${check.enabled ? 'Disable' : 'Enable'} ${rowLabel}`}
            onChange={() => onToggle(check.id, !check.enabled)}
          />
        </div>
      </div>

      <div id={`details-${domBase}`} hidden={!expanded}>
        {expanded && (
          <div className="space-y-2 pb-3 pt-1">
            <p className="wrap-anywhere text-xs text-port-text-muted">{check.description}</p>
            {seriesId ? <CheckMaturityStrip stats={stats} pending={statsPending} /> : null}

            {canSetSeverity ? (
              <div className="flex items-center gap-2">
                <label htmlFor={`sev-${domBase}`} className="text-[11px] text-port-text-muted">Severity</label>
                <select
                  id={`sev-${domBase}`}
                  value={check.severityOverride || ''}
                  disabled={saving}
                  aria-label={`Severity for ${rowLabel}`}
                  onChange={(e) => onSeveritySave(check.id, e.target.value || null)}
                  className="rounded border border-port-border bg-port-bg px-1.5 py-0.5 text-[11px] text-port-text focus:border-port-accent focus:outline-hidden disabled:opacity-50"
                >
                  <option value="">Default ({check.severityDefault})</option>
                  {SEVERITY_LEVELS.map((level) => (
                    <option key={level} value={level}>{level}</option>
                  ))}
                </select>
              </div>
            ) : null}

            {hasConfig ? (
              <div className="space-y-2 border-t border-port-border/60 pt-2">
                {check.configFields.map((field) => (
                  <ConfigField
                    key={field.key}
                    checkId={domBase}
                    context={rowLabel}
                    field={field}
                    value={check.config?.[field.key]}
                    disabled={saving}
                    onCommit={(key, val) => onConfigSave(check.id, { ...check.config, [key]: val })}
                  />
                ))}
              </div>
            ) : null}

            {canOverride ? (
              <div className="border-t border-port-border/60 pt-2">
                <button
                  type="button"
                  onClick={() => setSeriesExpanded((v) => !v)}
                  className="flex items-center gap-1 text-[11px] text-port-text-muted hover:text-port-text"
                  aria-expanded={seriesExpanded}
                  aria-label={`Override for this series: ${rowLabel}${hasSeriesOverride ? ' (active)' : ''}`}
                >
                  {seriesExpanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                  <Sliders size={12} />
                  Override for this series
                  {hasSeriesOverride ? (
                    <span className="ml-1 rounded bg-port-accent/15 px-1.5 py-0.5 text-[10px] text-port-accent">active</span>
                  ) : null}
                </button>
                {seriesExpanded ? (
                  <div className="mt-2 space-y-2.5">
                    <p className="text-[11px] text-port-text-muted">
                      Tune this check for the selected series only. Untouched fields fall through to the global value above.
                    </p>
                    {check.configFields.map((field) => (
                      <ConfigField
                        // Prefix the checkId so the per-series input ids never collide
                        // with the global form's (`cfg-<checkId>-<key>`). `domBase` already
                        // folds in the section scope (#1628) so a fanned dual-scope check
                        // stays unique here too.
                        // A failed save bumps the nonce, and another series is another record:
                        // both drop the draft, so the input never lingers on a threshold the
                        // runner won't use.
                        key={`${seriesId}:${seriesResetNonce}:${field.key}`}
                        checkId={`series-${domBase}`}
                        context={`${rowLabel}, this series`}
                        field={field}
                        value={seriesConfig?.[field.key] ?? check.config?.[field.key]}
                        disabled={seriesSaving}
                        // Send ONLY the changed key — the page merges it onto the freshest
                        // server-confirmed map, so a rapid second field edit (built before the
                        // first save lands) can't drop the first via a stale full-config snapshot.
                        onCommit={(key, val) => onSeriesConfigSave(check.id, { [key]: val })}
                      />
                    ))}
                    {hasSeriesOverride ? (
                      <button
                        type="button"
                        onClick={() => onSeriesConfigSave(check.id, null)}
                        aria-label={`Reset to global for ${rowLabel}`}
                        disabled={seriesSaving}
                        className="inline-flex items-center gap-1 text-[11px] text-port-text-muted hover:text-port-text disabled:opacity-50"
                      >
                        {seriesSaving ? <Loader2 size={12} className="animate-spin" /> : null}
                        Reset to global
                      </button>
                    ) : null}
                  </div>
                ) : null}
              </div>
            ) : null}

            {isCustom && (onEdit || onDelete) ? (
              <div className="flex items-center justify-end gap-2 border-t border-port-border/60 pt-2">
                {confirmDelete ? (
                  <ConfirmButtonPair
                    prompt="Delete this check?"
                    confirmText="Delete"
                    confirmIcon={Trash2}
                    busy={saving}
                    returnFocusRef={deleteTriggerRef}
                    ariaLabel={`Confirm delete ${rowLabel}`}
                    confirmAriaLabel={`Delete ${rowLabel}`}
                    cancelAriaLabel={`Cancel deletion of ${rowLabel}`}
                    className="w-full justify-end [&>span]:mr-auto"
                    onConfirm={() => { setConfirmDelete(false); onDelete?.(check.id); }}
                    onCancel={() => setConfirmDelete(false)}
                  />
                ) : (
                  <>
                    {onEdit ? (
                      <button
                        type="button"
                        onClick={() => onEdit(check.id)}
                        aria-label={`Edit ${rowLabel}`}
                        disabled={saving}
                        className="inline-flex items-center gap-1 text-[11px] text-port-text-muted hover:text-port-text disabled:opacity-50"
                      >
                        <Pencil size={12} /> Edit
                      </button>
                    ) : null}
                    {onDelete ? (
                      <button
                        ref={deleteTriggerRef}
                        aria-label={`Delete ${rowLabel}`}
                        type="button"
                        onClick={() => setConfirmDelete(true)}
                        disabled={saving}
                        className="inline-flex items-center gap-1 text-[11px] text-port-error hover:text-port-error/80 disabled:opacity-50"
                      >
                        <Trash2 size={12} /> Delete
                      </button>
                    ) : null}
                  </>
                )}
              </div>
            ) : null}
          </div>
        )}
      </div>
    </div>
  );
}

// Memoized so a parent re-render (run/selection state ticks) only re-renders the
// cards whose own row changed — onToggle/onConfigSave are stable (useCallback).
export default memo(EditorialCheckCard);
