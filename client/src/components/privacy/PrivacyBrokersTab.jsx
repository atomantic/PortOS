import { useState, useEffect, useCallback, useMemo } from 'react';
import ListLoadError from '../ui/ListLoadError';
import { useSearchParams } from '../../lib/router/index.js';
import {
  Search, ShieldOff, RefreshCw, CalendarClock, AlertTriangle,
  CheckCircle2, XCircle, ExternalLink, Loader2, Database, ChevronDown, ChevronRight,
} from '../icons';
import {
  getPrivacyScanStatus,
  getPrivacyBrokerCases,
  getPrivacyBrokers,
  getPrivacyOptOutDigest,
  getPrivacyOptOutSchedule,
  updatePrivacyOptOutSchedule,
  runPrivacyScan,
  runPrivacyOptOut,
  refreshPrivacyBrokers,
  recheckPrivacyCase,
  transitionPrivacyCase,
  setPrivacyBrokerEnabled,
  getPrivacyCaseEvidence,
  erasePrivacyCaseEvidence,
} from '../../services/apiPrivacy.js';
import { useAsyncAction } from '../../hooks/useAsyncAction';
import toast from '../ui/Toast';
import { timeAgo, formatDateShort } from '../../lib/formatters';
import BrokerCaseDrawer from './BrokerCaseDrawer';
import {
  CASE_STATES, CASE_STATE_TONE, EXPOSURE_MAP_STATES, BROKER_SOURCES, BROKER_CONFIDENCE,
  ACTION_TONES, BROKER_CONSENT_PURPOSES, CONSENT_SCOPES, manualCaseActions, labelFor, caseCodeLabel,
} from './constants';
import { isHttpUrl } from '../../lib/urlNormalize';
import CronSchedulePicker from '../CronSchedulePicker';
import Banner from '../ui/Banner';
import useLatestRequest from '../../hooks/useLatestRequest';

// Digest action icon by descriptor `icon` token (positive resolution vs dismiss).
const ACTION_ICONS = { check: CheckCircle2, x: XCircle };
const BROKER_SOURCE_LABELS = { badbool: 'the BADBOOL people-search list', caRegistry: 'the CA Data Broker Registry' };

// Stat chip for the exposure-map header.
function StatChip({ label, count, tone }) {
  return (
    <div className={`flex items-center gap-2 px-3 py-2 rounded-lg border ${tone || 'border-port-border'}`}>
      <span className="text-lg font-bold leading-none">{count}</span>
      <span className="text-[11px] uppercase tracking-wide opacity-80">{label}</span>
    </div>
  );
}

export default function PrivacyBrokersTab({ subjectId, consentScopes, onManageConsent }) {
  const [searchParams, setSearchParams] = useSearchParams();
  const openCaseId = searchParams.get('case');

  const [scanStatus, setScanStatus] = useState(null);
  const [cases, setCases] = useState(null);
  const [brokers, setBrokers] = useState(null);
  const [digest, setDigest] = useState(null);
  const [schedule, setSchedule] = useState(null);
  const [loading, setLoading] = useState(true);
  const [errors, setErrors] = useState({});
  const [installLoading, setInstallLoading] = useState(true);
  const [installErrors, setInstallErrors] = useState({});
  const [stateFilter, setStateFilter] = useState('');
  const [cronDraft, setCronDraft] = useState('');
  const [brokerListOpen, setBrokerListOpen] = useState(false);

  // Cases, exposure counts, and the digest are per-subject — `load` is also the
  // post-action refresh, so it runs after every scan/recheck/transition.
  const beginRequest = useLatestRequest();
  const load = useCallback(() => {
    const isCurrent = beginRequest();
    setLoading(true);
    Promise.allSettled([
      getPrivacyScanStatus({ subjectId, silent: true }), getPrivacyBrokerCases(undefined, { subjectId, silent: true }),
      getPrivacyOptOutDigest({ subjectId, silent: true }),
    ]).then(([s, c, d]) => {
      if (!isCurrent()) return;
      const errors = {};
      if (s.status === 'fulfilled') setScanStatus(s.value);
      else errors.scan = s.reason;
      if (c.status === 'fulfilled') setCases(c.value);
      else errors.cases = c.reason;
      if (d.status === 'fulfilled') setDigest(d.value);
      else errors.digest = d.reason;
      setErrors(errors);
      setLoading(false);
    });
  }, [subjectId, beginRequest]);

  useEffect(() => { load(); }, [load]);

  // The broker database and the recheck schedule are install-wide: they can't
  // change when the subject does, and re-pulling the whole broker list on every
  // case transition was pure waste.
  const beginInstallRequest = useLatestRequest();
  const loadInstallWide = useCallback(() => {
    const isCurrent = beginInstallRequest();
    setInstallLoading(true);
    Promise.allSettled([getPrivacyBrokers(undefined, { silent: true }), getPrivacyOptOutSchedule({ silent: true })]).then(([b, sch]) => {
      if (!isCurrent()) return;
      const errors = {};
      if (b.status === 'fulfilled') setBrokers(b.value);
      else errors.brokers = b.reason;
      if (sch.status === 'fulfilled') {
        setSchedule(sch.value);
        setCronDraft(sch.value?.cronExpression || '');
      } else errors.schedule = sch.reason;
      setInstallErrors(errors);
      setInstallLoading(false);
    });
  }, [beginInstallRequest]);

  useEffect(() => { loadInstallWide(); }, [loadInstallWide]);

  const brokerById = useMemo(() => new Map(brokers?.map((b) => [b.id, b])), [brokers]);
  const caseCounts = scanStatus?.caseCounts || {};
  const lastActivity = useMemo(() => {
    const times = (cases ?? []).map((c) => c.updatedAt).filter(Boolean).sort();
    return times.length ? times[times.length - 1] : null;
  }, [cases]);

  // Broker purposes this subject has no active grant for. `consentScopes` is
  // undefined until the parent's subject list loads — unknown is not "none
  // granted", so no warning until the grants are actually known.
  const missingPurposes = Array.isArray(consentScopes)
    ? BROKER_CONSENT_PURPOSES.filter((p) => !consentScopes.includes(p.id))
    : [];

  const boardCounts = useMemo(() => {
    const counts = {};
    for (const kase of cases ?? []) counts[kase.state] = (counts[kase.state] ?? 0) + 1;
    return counts;
  }, [cases]);
  const visibleCases = stateFilter ? cases?.filter((c) => c.state === stateFilter) : cases;
  const openCase = openCaseId ? cases?.find((c) => c.id === openCaseId) : null;

  // Sealed identity evidence (#8333) is not in the case list — the drawer
  // reveals it for the one open case. Keyed by case id so a stale response for
  // a previously-open case never renders under the current one.
  const [revealed, setRevealed] = useState(null);
  const openCaseSealed = Boolean(openCase?.identityEvidence?.sealed);
  const openCaseRowId = openCase?.id;
  // A re-scan/transition while the drawer is open bumps updatedAt → re-reveal.
  const openCaseUpdatedAt = openCase?.updatedAt;
  useEffect(() => {
    if (!openCaseRowId || !openCaseSealed) return undefined;
    let active = true;
    getPrivacyCaseEvidence(openCaseRowId, { silent: true })
      .then((r) => { if (active) setRevealed(r); })
      .catch(() => { if (active) setRevealed(null); });
    return () => { active = false; };
  }, [openCaseRowId, openCaseSealed, openCaseUpdatedAt]);
  const openCaseIdentity = openCaseSealed && revealed?.caseId === openCaseRowId ? revealed.evidence : null;

  // ── Run controls (synchronous passes — gate both while either runs) ─────────
  // The engine refuses to scan (`broker_scan`) or submit (`broker_optout`) for
  // a subject without an active grant of that exact purpose (403
  // SUBJECT_CONSENT_REQUIRED, #8332). Its raw message names the subject UUID,
  // so restate it as the action the user can actually take — the fix is
  // granting that purpose under Household, not retrying.
  // Restate, don't replace: the code/status ride along so a future surface can
  // act on the refusal instead of re-parsing a sentence.
  const runPass = (fn, scope) => fn({ silent: true, subjectId }).catch((err) => {
    if (err?.code !== 'SUBJECT_CONSENT_REQUIRED') throw err;
    const friendly = new Error(`No active consent for ${labelFor(CONSENT_SCOPES, scope).toLowerCase()} for this person — grant it under Household first`);
    friendly.code = err.code;
    friendly.status = err.status;
    throw friendly;
  });

  const [scanNow, scanRunning] = useAsyncAction(async () => {
    const r = await runPass(runPrivacyScan, 'broker_scan');
    load();
    const verdicts = Object.entries(r?.verdicts || {}).map(([k, v]) => `${v} ${labelFor(CASE_STATES, k).toLowerCase()}`).join(', ');
    toast.success(r?.reason === 'no_scan_vectors'
      ? 'Add a name to the vault (scan-eligible) to run a scan'
      : `Scan complete: ${r?.scanned || 0} verdicts${verdicts ? ` (${verdicts})` : ''}`);
    return r;
  }, { errorMessage: 'Scan failed' });

  const [optOutNow, optOutRunning] = useAsyncAction(async () => {
    const r = await runPass(runPrivacyOptOut, 'broker_optout');
    load();
    if (r?.nextActions?.length) {
      toast.error(r.nextActions.join('. '));
      return r;
    }
    const drafts = (r?.submitted || []).filter((s) => s.lane === 'email' && s.draftId).length;
    toast.success(r?.reason === 'no_disclosure_identity'
      ? 'Add a scan-eligible name to the vault to run an opt-out pass'
      : `Opt-out pass: ${r?.submitted?.length || 0} actioned, ${r?.skipped || 0} skipped${drafts ? `. ${drafts} email draft${drafts === 1 ? '' : 's'} waiting in Comms to send` : ''}`);
    return r;
  }, { errorMessage: 'Opt-out pass failed' });

  const [refreshList, refreshing] = useAsyncAction(async () => {
    const r = await refreshPrivacyBrokers({ silent: true });
    loadInstallWide();
    const failed = Object.entries(r?.sources || {}).filter(([, s]) => s?.ok === false).map(([key]) => BROKER_SOURCE_LABELS[key] || key);
    const summary = `${r?.added || 0} new (${r?.fetched || 0} fetched)`;
    if (failed.length) toast.warning(`Broker list partly refreshed: ${summary}. Could not download ${failed.join(' or ')}.`);
    else toast.success(`Broker list refreshed: ${summary}`);
    return r;
  }, { errorMessage: 'Broker refresh failed' });

  const passRunning = scanRunning || optOutRunning;

  // ── Schedule / autonomy toggles (persist immediately, restart the cron) ─────
  const [saveSchedule, scheduleSaving] = useAsyncAction(async (patch) => {
    const next = await updatePrivacyOptOutSchedule(patch, { silent: true });
    setSchedule(next);
    if (next?.cronExpression) setCronDraft(next.cronExpression);
    return next;
  }, { errorMessage: 'Failed to update schedule' });

  const toggleEnabled = async () => {
    const next = await saveSchedule({ enabled: !schedule.enabled });
    if (next) toast.success(next.enabled ? `Recheck scheduled (${next.cronExpression})` : 'Recheck schedule disabled');
  };
  const toggleAutoApprove = async () => {
    const next = await saveSchedule({ autoApproveOptOutEmails: !schedule.autoApproveOptOutEmails });
    if (next) toast.success(next.autoApproveOptOutEmails ? 'Pre-approve opt-out email drafts ON' : 'Pre-approve opt-out email drafts OFF');
  };
  const saveCron = async () => {
    const next = await saveSchedule({ cronExpression: cronDraft.trim() });
    if (next) toast.success(`Schedule set to "${next.cronExpression}"`);
  };
  const cronDirty = schedule && cronDraft.trim() !== (schedule.cronExpression || '');

  // ── Case controls ───────────────────────────────────────────────────────────
  const [caseBusy, setCaseBusy] = useState(false);
  const doRecheck = async (kase) => {
    setCaseBusy(true);
    const r = await recheckPrivacyCase(kase.id).catch(() => null);
    setCaseBusy(false);
    if (r) { toast.success('Case queued for re-check'); load(); }
  };
  const doTransition = async (kase, toState) => {
    setCaseBusy(true);
    const r = await transitionPrivacyCase(kase.id, toState, undefined).catch(() => null);
    setCaseBusy(false);
    if (r) { toast.success(`Case → ${labelFor(CASE_STATES, toState)}`); load(); }
  };

  const doEraseEvidence = async (kase) => {
    setCaseBusy(true);
    const r = await erasePrivacyCaseEvidence(kase.id).catch(() => null);
    setCaseBusy(false);
    if (r) { setRevealed(null); toast.success('Identity evidence erased'); load(); }
  };

  const openDrawer = (id) => { searchParams.set('case', id); setSearchParams(searchParams, { replace: false }); };
  const closeDrawer = () => { searchParams.delete('case'); setSearchParams(searchParams, { replace: false }); };

  // ── Broker enable/disable ─────────────────────────────────────────────────
  const toggleBroker = async (broker) => {
    const updated = await setPrivacyBrokerEnabled(broker.id, !broker.enabled).catch(() => null);
    if (updated) setBrokers((prev) => prev?.map((b) => (b.id === broker.id ? updated : b)));
  };

  if (loading && !scanStatus && !cases && !digest && !brokers && !schedule && Object.keys(errors).length === 0 && Object.keys(installErrors).length === 0) return <div className="text-gray-500 text-sm py-8 text-center">Loading broker exposure…</div>;

  return (
    <div className="space-y-6">
      {/* ── Exposure map header ── */}
      <section>
        {errors.scan && <ListLoadError what="broker scan status" error={errors.scan} onRetry={load} retrying={loading} />}
        <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
          <h2 className="text-sm font-semibold text-white">Exposure map</h2>
          <div className="flex flex-wrap items-center gap-3 text-xs text-gray-500">
            {scanStatus && <span>{scanStatus.enabledBrokers || 0} brokers enabled</span>}
            {scanStatus && <span>{scanStatus.dueForRecheck || 0} due for re-check</span>}
            {lastActivity && <span>Last activity {timeAgo(lastActivity)}</span>}
            {schedule?.enabled && schedule.nextRun && (
              <span className="inline-flex items-center gap-1"><CalendarClock size={12} /> Next run {formatDateShort(schedule.nextRun)}</span>
            )}
          </div>
        </div>
        {scanStatus && (
          <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-2">
            {EXPOSURE_MAP_STATES.map((st) => (
              <StatChip key={st} label={labelFor(CASE_STATES, st)} count={caseCounts[st] || 0} tone={CASE_STATE_TONE[st]} />
            ))}
          </div>
        )}
      </section>

      {/* ── Run controls ── */}
      <section className="bg-port-card border border-port-border rounded-lg p-4 space-y-4">
        <h2 className="text-sm font-semibold text-white">Run controls</h2>
        {missingPurposes.length > 0 && (
          <Banner
            tone="warning"
            icon={AlertTriangle}
            actions={onManageConsent && (
              <button
                onClick={onManageConsent}
                className="px-2.5 py-1 text-xs rounded border border-port-warning/40 hover:bg-port-warning/10"
              >
                Manage consent
              </button>
            )}
          >
            No active consent for {missingPurposes.map((p) => p.label.toLowerCase()).join(' or ')} for this person
            — {missingPurposes.length === 1 ? 'that purpose is' : 'those purposes are'} refused, including on the automatic
            schedule, until granted under Household.
          </Banner>
        )}
        <div className="flex flex-wrap gap-2">
          <button
            onClick={() => scanNow()}
            disabled={!scanStatus || passRunning}
            className="inline-flex items-center gap-1.5 px-3 py-2 text-sm rounded bg-port-accent text-white hover:bg-port-accent/80 disabled:opacity-50"
          >
            {scanRunning ? <Loader2 size={16} className="animate-spin" /> : <Search size={16} />}
            {scanRunning ? 'Scanning…' : 'Scan now'}
          </button>
          <button
            onClick={() => optOutNow()}
            disabled={!scanStatus || passRunning}
            className="inline-flex items-center gap-1.5 px-3 py-2 text-sm rounded border border-port-border text-gray-200 hover:text-white hover:bg-port-border/40 disabled:opacity-50"
          >
            {optOutRunning ? <Loader2 size={16} className="animate-spin" /> : <ShieldOff size={16} />}
            {optOutRunning ? 'Running…' : 'Run opt-out pass'}
          </button>
        </div>

        {/* Schedule + autonomy */}
        {installErrors.schedule && <ListLoadError what="opt-out schedule" error={installErrors.schedule} onRetry={loadInstallWide} retrying={installLoading} />}
        {schedule && (
          <div className="space-y-3 border-t border-port-border pt-3">
            <label className="flex items-center gap-2 cursor-pointer select-none">
              <input
                id="privacy-recheck-enabled"
                type="checkbox"
                checked={schedule.enabled}
                onChange={toggleEnabled}
                disabled={scheduleSaving}
                className="accent-port-accent"
              />
              <span className="text-sm text-gray-200">Automatic recheck schedule</span>
              {schedule.enabled && (
                <span className="text-[11px] text-gray-500">runs a scan + opt-out pass on the cron below for each person with that consent</span>
              )}
            </label>

            <div className="space-y-2">
              <span className="text-[11px] uppercase tracking-wide text-gray-500">Recheck cadence</span>
              <CronSchedulePicker value={cronDraft} onChange={setCronDraft} />
              <button
                onClick={saveCron}
                disabled={!cronDirty || scheduleSaving}
                className="px-2.5 py-1 text-xs rounded border border-port-border text-gray-300 hover:text-white hover:bg-port-border/40 disabled:opacity-40"
              >
                Save cron
              </button>
              <span className="text-[11px] text-gray-600">min hour dom month dow</span>
            </div>

            <label className="flex items-center gap-2 cursor-pointer select-none">
              <input
                id="privacy-auto-approve"
                type="checkbox"
                checked={schedule.autoApproveOptOutEmails}
                onChange={toggleAutoApprove}
                disabled={scheduleSaving}
                className="accent-port-accent"
              />
              <span className="text-sm text-gray-200">Pre-approve opt-out email drafts</span>
              <span className="text-[11px] text-gray-500">pre-approves the draft only; you still send it from Comms. Web forms always queue as human tasks</span>
            </label>
          </div>
        )}
      </section>

      {/* ── Human-task digest ── */}
      {errors.digest && <ListLoadError what="opt-out digest" error={errors.digest} onRetry={load} retrying={loading} />}
      {digest?.total > 0 && (
        <section className="bg-port-warning/5 border border-port-warning/30 rounded-lg p-4 space-y-3">
          <div className="flex items-center gap-2">
            <AlertTriangle size={16} className="text-port-warning" />
            <h2 className="text-sm font-semibold text-white">Human tasks ({digest.total})</h2>
            <span className="text-[11px] text-gray-500">{digest.humanTasks} manual · {digest.blocked} blocked{digest.verifying > 0 ? ` · ${digest.verifying} to confirm` : ''}</span>
          </div>
          <div className="space-y-2">
            {digest.items.map((item) => (
              <div key={item.caseId} className="flex flex-wrap items-center justify-between gap-2 bg-port-card border border-port-border rounded p-2.5">
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2 flex-wrap">
                    <button type="button" onClick={() => openDrawer(item.caseId)} className="text-sm text-white truncate hover:underline text-left" aria-label={`Open case for ${item.brokerName || item.brokerId}`}>{item.brokerName || item.brokerId}</button>
                    <span className={`text-[10px] px-1.5 py-0.5 rounded border ${CASE_STATE_TONE[item.state] || ''}`}>
                      {labelFor(CASE_STATES, item.state)}
                    </span>
                  </div>
                  {item.reason && <div className="text-[11px] text-gray-500 mt-0.5">{caseCodeLabel(item.reason)}{item.channel ? ` · ${caseCodeLabel(item.channel)}` : ''}</div>}
                  {item.state === 'verification_pending' && (
                    item.verificationUrl && isHttpUrl(item.verificationUrl) ? (
                      <a href={item.verificationUrl} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-xs text-port-accent hover:underline mt-1">
                        <ExternalLink size={12} /> Open the broker&apos;s confirmation link
                      </a>
                    ) : <div className="text-[11px] text-gray-500 mt-0.5">Waiting on the broker&apos;s confirmation email</div>
                  )}
                  {item.playbook?.length > 0 && (
                    <ol className="list-decimal list-inside space-y-0.5 text-xs text-gray-300 mt-1.5">
                      {item.playbook.map((step, i) => <li key={i}>{step}</li>)}
                    </ol>
                  )}
                  {item.disclosedFields?.length > 0 && (
                    <div className="text-[11px] text-gray-500 mt-1">
                      Fields to disclose:{' '}
                      {item.disclosedFields.map((f) => (
                        <span key={f} className="inline-block text-[10px] px-1.5 py-0.5 mr-1 rounded border border-port-border text-gray-400">{f}</span>
                      ))}
                    </div>
                  )}
                </div>
                <div className="flex items-center gap-1 shrink-0">
                  {item.state === 'blocked' && item.searchUrl && isHttpUrl(item.searchUrl) && (
                    <a href={item.searchUrl} target="_blank" rel="noreferrer" title="Check manually in your browser" aria-label="Check manually in your browser" className="p-1.5 rounded text-gray-400 hover:text-white hover:bg-port-border/50">
                      <Search size={15} />
                    </a>
                  )}
                  {item.optoutUrl && isHttpUrl(item.optoutUrl) && (
                    <a href={item.optoutUrl} target="_blank" rel="noreferrer" title="Open opt-out page" aria-label="Open opt-out page" className="p-1.5 rounded text-gray-400 hover:text-white hover:bg-port-border/50">
                      <ExternalLink size={15} />
                    </a>
                  )}
                  {manualCaseActions(item.state, item.allowedTransitions).map((action) => {
                    const Icon = ACTION_ICONS[action.icon] || CheckCircle2;
                    return (
                      <button key={action.target} onClick={() => doTransition({ id: item.caseId }, action.target)} disabled={caseBusy} title={action.label} aria-label={action.label} className={`pointer-coarse:min-h-11 pointer-coarse:min-w-11 p-1.5 rounded ${ACTION_TONES[action.tone]?.chip || ''} disabled:opacity-50`}>
                        <Icon size={15} />
                      </button>
                    );
                  })}
                </div>
              </div>
            ))}
          </div>
        </section>
      )}

      {/* ── Case board ── */}
      <section className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-sm font-semibold text-white">Case board</h2>
          {cases && (
            <div className="flex items-center gap-2">
              <label htmlFor="privacy-case-filter" className="text-[11px] uppercase tracking-wide text-gray-500">State</label>
              <select
                id="privacy-case-filter"
                value={stateFilter}
                onChange={(e) => setStateFilter(e.target.value)}
                className="px-2 py-1 text-sm rounded bg-port-bg border border-port-border text-gray-200"
              >
                <option value="">All ({cases.length})</option>
                {CASE_STATES.filter((s) => boardCounts[s.id]).map((s) => (
                  <option key={s.id} value={s.id}>{s.label} ({boardCounts[s.id]})</option>
                ))}
              </select>
            </div>
          )}
        </div>

        {errors.cases && <ListLoadError what="broker cases" error={errors.cases} onRetry={load} retrying={loading} />}
        {cases && (visibleCases.length === 0 ? (
          <div className="border border-dashed border-port-border rounded-lg p-8 text-center text-gray-500 text-sm">
            {cases.length === 0 ? 'No cases yet. Run a scan to check your exposure across data brokers.' : 'No cases match this filter.'}
          </div>
        ) : (
          <div className="space-y-1.5">
            {visibleCases.map((c) => {
              const broker = brokerById.get(c.brokerId);
              const listingCount = c.identityEvidence?.listingCount ?? 0;
              return (
                <button
                  key={c.id}
                  onClick={() => openDrawer(c.id)}
                  className="w-full text-left bg-port-card border border-port-border rounded-lg p-3 hover:border-port-accent/50 transition-colors"
                >
                  <div className="flex flex-wrap items-center gap-2">
                    <span className={`text-[10px] px-1.5 py-0.5 rounded border ${CASE_STATE_TONE[c.state] || ''}`}>
                      {labelFor(CASE_STATES, c.state)}
                    </span>
                    <span className="text-sm text-white truncate flex-1 min-w-0">{c.brokerName || c.brokerId}</span>
                    {broker?.clusterParent && (
                      <span className="text-[10px] px-1.5 py-0.5 rounded border border-port-accent/30 text-port-accent">cluster child</span>
                    )}
                    {c.brokerTier !== undefined && (
                      <span className="text-[10px] px-1.5 py-0.5 rounded border border-port-border text-gray-500">T{c.brokerTier}</span>
                    )}
                    {listingCount > 0 && (
                      <span className="text-[10px] text-gray-500">{listingCount} listing{listingCount > 1 ? 's' : ''}</span>
                    )}
                    {c.nextRecheckAt && (
                      <span className="text-[10px] text-gray-500">recheck {formatDateShort(c.nextRecheckAt)}</span>
                    )}
                  </div>
                </button>
              );
            })}
          </div>
        ))}
      </section>

      {/* ── Broker database ── */}
      <section className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <button
            type="button"
            aria-expanded={Boolean(brokerListOpen)}
            onClick={() => setBrokerListOpen((o) => !o)}
            className="inline-flex items-center gap-1.5 text-sm font-semibold text-white"
          >
            {brokerListOpen ? <ChevronDown aria-hidden="true" size={16} /> : <ChevronRight aria-hidden="true" size={16} />}
            <Database size={15} className="text-gray-500" /> Broker database{brokers && ` (${brokers.length})`}
          </button>
          <button
            onClick={() => refreshList()}
            disabled={refreshing}
            className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs rounded border border-port-border text-gray-300 hover:text-white hover:bg-port-border/40 disabled:opacity-50"
          >
            {refreshing ? <Loader2 size={14} className="animate-spin" /> : <RefreshCw size={14} />}
            Refresh broker list
          </button>
        </div>
        {installErrors.brokers && <ListLoadError what="broker database" error={installErrors.brokers} onRetry={loadInstallWide} retrying={installLoading} />}
        {brokerListOpen && brokers && (
          <div className="space-y-1.5">
            {brokers.map((b) => (
              <div key={b.id} className="flex flex-wrap items-center justify-between gap-2 bg-port-card border border-port-border rounded-lg p-2.5">
                <div className="min-w-0 flex items-center gap-2 flex-wrap">
                  <span className="text-sm text-white truncate">{b.name}</span>
                  <span className="text-[10px] px-1.5 py-0.5 rounded border border-port-border text-gray-500">T{b.tier}</span>
                  <span className="text-[10px] px-1.5 py-0.5 rounded border border-port-border text-gray-500">{labelFor(BROKER_SOURCES, b.source)}</span>
                  <span className="text-[10px] px-1.5 py-0.5 rounded border border-port-border text-gray-500">{labelFor(BROKER_CONFIDENCE, b.confidence)}</span>
                  {b.clusterParent && <span className="text-[10px] px-1.5 py-0.5 rounded border border-port-accent/30 text-port-accent">child of {b.clusterParent}</span>}
                </div>
                <label className="flex items-center gap-1.5 cursor-pointer select-none shrink-0">
                  <input type="checkbox" checked={b.enabled} onChange={() => toggleBroker(b)} className="accent-port-accent" aria-label={`Enable ${b.name}`} />
                  <span className="text-[11px] text-gray-400">{b.enabled ? 'Enabled' : 'Disabled'}</span>
                </label>
              </div>
            ))}
          </div>
        )}
      </section>

      <BrokerCaseDrawer
        open={!!openCaseId}
        caseData={openCase}
        broker={openCase ? brokerById.get(openCase.brokerId) : null}
        onClose={closeDrawer}
        onRecheck={doRecheck}
        onTransition={doTransition}
        identity={openCaseIdentity}
        onEraseEvidence={doEraseEvidence}
        busy={caseBusy}
      />
    </div>
  );
}
