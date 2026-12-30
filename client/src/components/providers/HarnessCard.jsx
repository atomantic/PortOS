import { useEffect, useRef } from 'react';
import { Link } from '../../lib/router/index.js';
import {
  ArrowUpCircle,
  CheckCircle2,
  Download,
  ExternalLink,
  Gauge,
  Loader2,
  PowerOff,
  RefreshCw,
  TerminalSquare,
  Trash2,
} from '../icons';
import Pill from '../ui/Pill';
import Banner from '../ui/Banner';
import ToggleSwitch from '../ToggleSwitch';
import InlineConfirmRow from '../ui/InlineConfirmRow';
import InfoTooltip from '../ui/InfoTooltip';
import { useConfirmDelete } from '../../hooks/useConfirmDelete';
import { pluralize } from '../../lib/textUtils';
import { serviceReadinessCopy } from '../../lib/providerManagement';
import { HARNESS_GUIDES } from './harnessGuides';

/** How the enablement verdict reads under the switch. */
const SOURCE_COPY = {
  always: 'Always on — PortOS runs this itself',
  setting: 'Set by you',
  detected: 'Following the binary: on while it is installed',
  default: 'On by default until the binary is probed',
};

const METHOD_LABEL = { cli: 'CLI', tui: 'TUI', api: 'API' };

/** Every harness whose vendor bills a subscription quota the Usage page shows. */
const QUOTA_TRACKED = new Set(['claude', 'codex', 'grok', 'antigravity']);

function GuideList({ title, items, tone }) {
  if (!items?.length) return null;
  return (
    <div>
      <p className={`font-semibold ${tone}`}>{title}</p>
      <ul className="mt-0.5 list-disc space-y-0.5 pl-4">
        {items.map((item) => <li key={item}>{item}</li>)}
      </ul>
    </div>
  );
}

function HarnessGuide({ guide }) {
  return (
    <div className="space-y-2 leading-snug">
      <p><span className="font-semibold text-white">Best for:</span> {guide.bestFor}</p>
      <GuideList title="Strengths" items={guide.strengths} tone="text-port-success-text" />
      <GuideList title="Limits" items={guide.limits} tone="text-port-warning-text" />
    </div>
  );
}

export default function HarnessCard({
  harness,
  detail,
  runtime,
  compatibleCount,
  presetCount,
  subscription,
  selected,
  busy,
  onToggle,
  onAction,
  onRefreshModels,
  refreshing,
  refreshResult,
}) {
  const ref = useRef(null);
  useEffect(() => {
    if (selected) ref.current?.scrollIntoView?.({ block: 'nearest' });
  }, [selected]);

  const alwaysOn = harness.source === 'always';
  const { isConfirming, requestDelete, cancelDelete, confirmDelete } = useConfirmDelete();

  const isInstalled = detail ? Boolean(detail.installed) : harness.detected === true;
  const isNotProbed = !detail && harness.detected === null;
  const version = detail?.version || harness.version || null;
  const latestVersion = detail?.latestVersion || null;
  const npmAheadVersion = detail?.npmAheadVersion || null;
  const updateAvailable = Boolean(detail?.updateAvailable);
  const updatable = Boolean(detail?.updatable);
  const installable = Boolean(detail?.installable ?? runtime?.installable);
  const installUnified = Boolean(detail?.installUnified ?? runtime?.installUnified);
  const blockedReason = detail?.blockedReason || runtime?.blockedReason || null;
  const removable = Boolean(detail?.removable);
  const canRefreshModels = Boolean(detail?.listsModels && isInstalled);
  const effectiveLabel = detail?.label || runtime?.label || harness.label;
  const effectiveCommand = detail?.command || harness.id;
  const guide = HARNESS_GUIDES[harness.id] || null;

  return (
    <article
      ref={ref}
      aria-labelledby={`harness-${harness.id}-title`}
      className={`bg-port-card border rounded-xl p-4 space-y-3 ${selected ? 'border-port-accent ring-1 ring-port-accent/40' : 'border-port-border'}`}
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="flex items-center">
            <h2 id={`harness-${harness.id}-title`} className="text-base font-semibold text-white flex items-center gap-2">
              <TerminalSquare className="w-4 h-4 text-port-accent shrink-0" aria-hidden="true" />
              <Link to={`/ai/harnesses/${encodeURIComponent(harness.id)}`} className="hover:underline">{harness.label}</Link>
              <code className="text-xs font-mono text-gray-500">{harness.id}</code>
            </h2>
            {guide && (
              <InfoTooltip label={`Why use ${harness.label}`} width={300} align="start" placement="below" panelClassName="max-w-[calc(100vw-1rem)]">
                <HarnessGuide guide={guide} />
              </InfoTooltip>
            )}
          </div>
          <p className="mt-1 text-xs text-gray-500">{SOURCE_COPY[harness.source] || ''}</p>
        </div>
        {alwaysOn ? (
          <Pill tone="success" size="xs" icon={CheckCircle2}>Always on</Pill>
        ) : (
          <span className="flex items-center gap-2 text-sm text-gray-300">
            <ToggleSwitch
              size="sm"
              enabled={harness.enabled}
              disabled={busy}
              ariaLabel={`${harness.enabled ? 'Disable' : 'Enable'} ${harness.label}`}
              onChange={() => onToggle(harness, !harness.enabled)}
            />
            {harness.enabled ? 'Enabled' : 'Disabled'}
          </span>
        )}
      </div>

      <div className="flex flex-wrap items-center gap-2 text-xs">
        {harness.modes.map((mode) => (
          <Pill key={mode} tone="muted" size="xs" mono>{METHOD_LABEL[mode] || mode}</Pill>
        ))}
        <span className="text-gray-400">{pluralize(compatibleCount, 'compatible service')}</span>
        <span className="text-gray-500">·</span>
        <span className="text-gray-400">{pluralize(presetCount, 'preset')}</span>
      </div>

      {!alwaysOn && (
        <div className="space-y-2 text-xs">
          {isInstalled && (
            <div className="flex flex-wrap items-center gap-x-2 text-[11px] text-gray-500">
              <span>Installed {version || 'version unknown'}</span>
              {latestVersion && <span>· Latest {latestVersion}{detail?.latestVersionSource === 'homebrew' ? ' on Homebrew' : ''}</span>}
              {npmAheadVersion && <span>· npm has {npmAheadVersion}; Update can install it once Homebrew publishes it</span>}
              {detail?.package && <span className="font-mono">· {detail.package}</span>}
            </div>
          )}

          <div className="flex flex-wrap items-center gap-2">
            {isInstalled ? (
              updateAvailable ? (
                <Pill tone="warning" size="xs" icon={ArrowUpCircle}>Update available</Pill>
              ) : (
                <Pill tone="success" size="xs" icon={CheckCircle2}>
                  Installed{version ? ` · ${version}` : ''}{detail?.unified ? ' · Unified' : ''}
                </Pill>
              )
            ) : isNotProbed ? (
              <Pill tone="muted" size="xs">Binary not probed yet</Pill>
            ) : (
              <Pill tone="warning" size="xs" icon={PowerOff}>Binary not found</Pill>
            )}

            {((!isInstalled && installable) || installUnified) && (
              <button
                type="button"
                onClick={() => onAction(detail || runtime || harness, installUnified ? 'install-unified' : 'install')}
                className="port-studio-btn port-btn-tint gap-1 px-2.5 py-1 rounded"
              >
                <Download className="w-3.5 h-3.5" aria-hidden="true" /> Install {installUnified ? 'Grok Unified' : effectiveLabel}
              </button>
            )}

            {!isInstalled && !installable && blockedReason && (
              <span className="text-gray-500">{blockedReason}</span>
            )}

            {isInstalled && (updateAvailable || updatable) && (
              <button
                type="button"
                onClick={() => onAction(detail || harness, 'update')}
                aria-label={`Update ${effectiveLabel}`}
                className={`inline-flex items-center gap-1 px-2.5 py-1 rounded transition-colors ${
                  updateAvailable
                    ? 'bg-port-accent text-port-on-accent hover:bg-port-accent/80'
                    : 'border border-port-border text-gray-300 hover:border-port-accent hover:text-white'
                }`}
              >
                <ArrowUpCircle className="w-3.5 h-3.5" aria-hidden="true" /> Update
              </button>
            )}

            {canRefreshModels && (
              <button
                type="button"
                disabled={refreshing}
                onClick={() => onRefreshModels(detail || harness)}
                aria-label={`Refresh models ${effectiveLabel}`}
                className="inline-flex items-center gap-1 px-2.5 py-1 rounded border border-port-border text-gray-300 hover:border-port-accent hover:text-white transition-colors disabled:opacity-50"
              >
                {refreshing ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
                ) : (
                  <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" />
                )}
                Refresh models
              </button>
            )}

            {isInstalled && removable && (
              <button
                type="button"
                onClick={() => requestDelete(harness.id)}
                aria-label={`Remove ${effectiveLabel}`}
                className="inline-flex items-center gap-1 px-2.5 py-1 rounded border border-port-border text-gray-400 hover:border-port-error hover:text-port-error transition-colors"
              >
                <Trash2 className="w-3.5 h-3.5" aria-hidden="true" /> Remove
              </button>
            )}

            {detail?.docsUrl && (
              <a
                href={detail.docsUrl}
                target="_blank"
                rel="noreferrer"
                aria-label={`Vendor docs ${effectiveLabel}`}
                className="text-port-accent hover:underline inline-flex items-center gap-1"
              >
                Vendor docs <ExternalLink className="w-3 h-3" aria-hidden="true" />
              </a>
            )}

            {QUOTA_TRACKED.has(harness.id) && (
              <Link to="/devtools/usage" aria-label={`Quota ${effectiveLabel}`} className="text-port-accent hover:underline inline-flex items-center gap-1">
                <Gauge className="w-3 h-3" aria-hidden="true" /> Quota
              </Link>
            )}
          </div>

          {isConfirming(harness.id) && (
            <InlineConfirmRow
              className="mt-2"
              autoFocus
              dismissOnEscape
              aria-label={`Remove ${effectiveLabel}`}
              question={`Remove ${effectiveLabel}? PortOS will use npm to remove the package supplying \`${effectiveCommand}\` on its PATH. It cannot tell how it was installed; if another package manager installed it, cancel and use that manager. ${pluralize(detail?.providers?.length || 0, 'provider')} use \`${effectiveCommand}\` and will show as needing setup until it is reinstalled — their settings are kept.`}
              confirmText="Remove"
              onConfirm={() => confirmDelete(() => onAction(detail || harness, 'uninstall'))}
              onCancel={cancelDelete}
            />
          )}

          {refreshResult && (
            <Banner tone={refreshResult.ok ? 'success' : 'warning'} size="sm" className="mt-2">
              {refreshResult.message}
            </Banner>
          )}
        </div>
      )}

      {subscription && (
        <p className="text-xs text-gray-400">
          Subscription:{' '}
          <Link to={`/ai/services/${encodeURIComponent(subscription.slug)}`} className="text-port-accent hover:underline">
            {subscription.label}
          </Link>
          {' — '}{serviceReadinessCopy(subscription.readiness).reason}
        </p>
      )}
    </article>
  );
}
