import { useState, useEffect, useCallback } from 'react';
import { useNavigate } from '../../lib/router/index.js';
import { ShieldCheck, ShieldAlert, KeyRound, Building2, ArrowRight, ShieldOff } from '../icons';
import { getPrivacyStatus, getPrivacyOrgs, getPrivacyScanStatus } from '../../services/apiPrivacy.js';
import {
  VAULT_TYPES, ORG_TRUST_LEVELS, TRUST_TONE, labelFor, CASE_STATES, CASE_STATE_TONE,
  privacyTabPath,
} from './constants';
import ListLoadError from '../ui/ListLoadError';
import useLatestRequest from '../../hooks/useLatestRequest';

// Broker case states surfaced on the Overview summary (#2146).
const OVERVIEW_BROKER_STATES = ['found', 'optout_in_progress', 'human_task_queued', 'confirmed_removed'];

export default function PrivacyOverviewTab({ subjectId }) {
  const navigate = useNavigate();
  const [status, setStatus] = useState(null);
  const [orgs, setOrgs] = useState(null);
  const [scanStatus, setScanStatus] = useState(null);
  const [loading, setLoading] = useState(true);

  const [errors, setErrors] = useState({});
  const beginRequest = useLatestRequest();
  const load = useCallback(() => {
    const isCurrent = beginRequest();
    setLoading(true);
    Promise.allSettled([
      getPrivacyStatus({ subjectId, silent: true }), getPrivacyOrgs({}, { subjectId, silent: true }),
      getPrivacyScanStatus({ subjectId, silent: true }),
    ]).then(([s, o, b]) => {
      if (!isCurrent()) return;
      const errors = {};
      if (s.status === 'fulfilled') setStatus(s.value);
      else errors.status = s.reason;
      if (o.status === 'fulfilled') setOrgs(o.value);
      else errors.orgs = o.reason;
      if (b.status === 'fulfilled') setScanStatus(b.value);
      else errors.scan = b.reason;
      setErrors(errors);
      setLoading(false);
    });
  }, [subjectId, beginRequest]);

  useEffect(() => { load(); }, [load]);

  // Cross-tab links carry the active subject so a drill-down never silently
  // snaps back to `self`.
  const goTo = (tab) => navigate(privacyTabPath(tab, subjectId));

  if (loading && !status && !orgs && !scanStatus && Object.keys(errors).length === 0) return <div className="text-gray-500 text-sm py-8 text-center">Loading privacy status…</div>;

  const recordCounts = status?.recordCounts || {};
  const totalRecords = Object.values(recordCounts).reduce((a, b) => a + b, 0);
  const keyConfigured = status?.keyConfigured !== false;

  const trustCounts = ORG_TRUST_LEVELS.map((t) => ({
    ...t,
    count: (orgs ?? []).filter((o) => o.trust === t.id).length,
  }));

  const caseCounts = scanStatus?.caseCounts || {};
  const totalCases = Object.values(caseCounts).reduce((a, b) => a + b, 0);

  return (
    <div className="space-y-6">
      <p className="text-sm text-gray-500 max-w-2xl">
        Vault values stay hidden until you reveal them.
      </p>

      {errors.status && <ListLoadError what="privacy status" error={errors.status} onRetry={load} retrying={loading} />}
      {errors.orgs && <ListLoadError what="organizations" error={errors.orgs} onRetry={load} retrying={loading} />}
      {errors.scan && <ListLoadError what="broker scan status" error={errors.scan} onRetry={load} retrying={loading} />}

      <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
        {/* Encryption status */}
        {status && (
          <div className="bg-port-card border border-port-border rounded-lg p-5">
            <div className="flex items-center gap-2 mb-3">
              <KeyRound size={18} className="text-port-accent" />
              <span className="text-sm font-semibold text-white">Encryption</span>
            </div>
            {keyConfigured ? (
              <div className="flex items-center gap-2 text-port-success text-sm">
                <ShieldCheck size={16} /> Engaged (AES-256-GCM)
              </div>
            ) : (
              <div className="flex items-center gap-2 text-port-warning text-sm">
                <ShieldAlert size={16} />
                {totalRecords > 0
                  ? 'Saved values need the original PRIVACY_VAULT_KEY'
                  : 'Key auto-provisions on first record'}
              </div>
            )}
            {keyConfigured && (
              <p className="text-xs text-gray-400 mt-2">
                The key is in this install’s <code>.env</code> file. Backups leave it out, so keep a copy of
                the <code className="break-words">PRIVACY_VAULT_KEY</code> line somewhere safe.
              </p>
            )}
            {!keyConfigured && totalRecords > 0 && (
              <p className="text-xs text-gray-400 mt-2">
                Put that line back in this install’s <code>.env</code> file and restart PortOS.
              </p>
            )}
            <p className="text-xs text-gray-500 mt-2">
              Protects against DB / backup / disk exposure — not a live host compromise.
            </p>
          </div>
        )}

        {/* Vault records */}
        {status && (
          <button
            onClick={() => goTo('vault')}
            className="text-left bg-port-card border border-port-border rounded-lg p-5 hover:border-port-accent/50 transition-colors group"
          >
            <div className="flex items-center justify-between mb-3">
              <span className="text-sm font-semibold text-white">Vault records</span>
              <ArrowRight size={16} className="text-gray-600 group-hover:text-port-accent transition-colors" />
            </div>
            <div className="text-2xl font-bold text-white mb-1">{totalRecords}</div>
            <div className="flex flex-wrap gap-1.5">
              {VAULT_TYPES.filter((t) => recordCounts[t.id]).map((t) => (
                <span key={t.id} className="text-[10px] px-1.5 py-0.5 rounded border border-port-border text-gray-400">
                  {recordCounts[t.id]} {t.label.toLowerCase()}
                </span>
              ))}
              {totalRecords === 0 && <span className="text-xs text-gray-500">No records yet</span>}
            </div>
          </button>
        )}

        {/* Organizations */}
        {orgs && (
          <button
            onClick={() => goTo('organizations')}
            className="text-left bg-port-card border border-port-border rounded-lg p-5 hover:border-port-accent/50 transition-colors group"
          >
            <div className="flex items-center justify-between mb-3">
              <span className="inline-flex items-center gap-1.5 text-sm font-semibold text-white">
                <Building2 size={16} className="text-gray-500" /> Organizations
              </span>
              <ArrowRight size={16} className="text-gray-600 group-hover:text-port-accent transition-colors" />
            </div>
            <div className="text-2xl font-bold text-white mb-1">{orgs.length}</div>
            <div className="flex flex-wrap gap-1.5">
              {trustCounts.filter((t) => t.count > 0).map((t) => (
                <span key={t.id} className={`text-[10px] px-1.5 py-0.5 rounded border ${TRUST_TONE[t.id] || ''}`}>
                  {t.count} {labelFor(ORG_TRUST_LEVELS, t.id).toLowerCase()}
                </span>
              ))}
              {orgs.length === 0 && <span className="text-xs text-gray-500">None tracked yet</span>}
            </div>
          </button>
        )}
      </div>

      {/* Data-broker exposure summary (#2146) */}
      {scanStatus && (
        <button
          onClick={() => goTo('brokers')}
          className="w-full text-left bg-port-card border border-port-border rounded-lg p-5 hover:border-port-accent/50 transition-colors group"
        >
          <div className="flex items-center justify-between mb-3">
            <span className="inline-flex items-center gap-1.5 text-sm font-semibold text-white">
              <ShieldOff size={16} className="text-gray-500" /> Data brokers
            </span>
            <ArrowRight size={16} className="text-gray-600 group-hover:text-port-accent transition-colors" />
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            {totalCases === 0 ? (
              <span className="text-xs text-gray-500">
                {scanStatus?.enabledBrokers || 0} brokers tracked — no scan run yet
              </span>
            ) : (
              OVERVIEW_BROKER_STATES.filter((st) => caseCounts[st]).map((st) => (
                <span key={st} className={`text-[10px] px-1.5 py-0.5 rounded border ${CASE_STATE_TONE[st] || ''}`}>
                  {caseCounts[st]} {labelFor(CASE_STATES, st).toLowerCase()}
                </span>
              ))
            )}
          </div>
        </button>
      )}
    </div>
  );
}
