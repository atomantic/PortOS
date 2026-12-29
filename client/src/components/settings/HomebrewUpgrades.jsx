import { useEffect, useRef, useState } from 'react';
import { ArrowUpCircle, Lock, RefreshCw, Unlock, Wrench } from '../icons';
import toast from '../ui/Toast';
import Pill from '../ui/Pill';
import ListLoadError from '../ui/ListLoadError';
import BrailleSpinner from '../BrailleSpinner';
import {
  getHomebrewStatus,
  holdHomebrewPackages,
  repairHomebrewFallout,
  setHomebrewIgnored,
  upgradeHomebrewPackages,
} from '../../services/apiSystem.js';
import { subscribeSocketEvent } from '../../hooks/useSocketEvent';
import { useSocketResource } from '../../hooks/useSocketResource';
import { mergeSoftwareJobLines } from '../../lib/softwareJobLines.js';
import { formatCount, formatDateTime } from '../../lib/formatters';

const EVENTS = ['software:changed'];
const PROGRESS_EVENT = 'software:homebrew';
const readStatus = () => getHomebrewStatus({ silent: true });

const RISKS = {
  breaking: { label: 'Breaks PortOS', tone: 'error' },
  caution: { label: 'Check after', tone: 'warning' },
  safe: { label: 'Safe', tone: 'success' },
  pinned: { label: 'Held', tone: 'note' },
};
const keyFor = ({ kind, name }) => `${kind}:${name}`;
const selectable = pkg => !pkg.ignored && pkg.risk !== 'pinned';
// Breaking upgrades start unticked; everything else eligible is checked by default.
const preselected = packages => new Set(packages.filter(pkg => !pkg.ignored && (pkg.risk === 'safe' || pkg.risk === 'caution')).map(keyFor));

const LOG_LINES = 6;
const LOG_KEEP = 200;
const buttonClass = 'inline-flex min-h-[36px] items-center gap-1.5 rounded border px-3 text-xs disabled:opacity-50';
const secondaryButton = `${buttonClass} border-port-border text-port-text/85 hover:border-port-accent hover:text-port-text`;
const primaryButton = `${buttonClass} border-port-accent/40 bg-port-accent/10 text-port-accent hover:bg-port-accent/20`;

function PackageRow({ pkg, checked, disabled, onToggle, onHold, onIgnore }) {
  const risk = RISKS[pkg.risk] || RISKS.safe;
  const holdable = pkg.kind === 'formula' && pkg.risk !== 'safe';
  const id = `brew-${pkg.kind}-${pkg.name}`;
  return (
    <li className="flex gap-3 px-3 py-3">
      <input
        id={id}
        type="checkbox"
        className="mt-1 h-4 w-4 shrink-0 accent-port-accent"
        checked={checked}
        disabled={disabled || !selectable(pkg)}
        onChange={() => onToggle(keyFor(pkg))}
      />
      <div className="min-w-0 flex-1 space-y-1">
        <div className="flex flex-wrap items-center gap-2">
          <label htmlFor={id} className="text-sm font-medium text-port-text break-all">{pkg.name}</label>
          {pkg.kind === 'cask' && <span className="text-xs text-port-text-muted">app</span>}
          <Pill tone={risk.tone} size="xs">{risk.label}</Pill>
          {pkg.ignored && <Pill tone="note" size="xs">Ignored</Pill>}
          <span className="font-mono text-xs text-port-text/85">
            {pkg.installed || '—'} <span className="text-port-text-muted">→</span> <span className="text-port-accent">{pkg.current}</span>
          </span>
        </div>
        {pkg.reasons.map((reason) => <p key={reason} className="text-xs text-port-text-muted break-words">{reason}</p>)}
      </div>
      <div className="flex shrink-0 flex-col items-end gap-1">
        <button type="button" onClick={() => onIgnore(pkg)} disabled={disabled} className={secondaryButton}
          aria-label={`${pkg.ignored ? 'Stop ignoring' : 'Ignore'} ${pkg.name}`}
          title="Skip this package in PortOS; doesn’t change Homebrew itself">
          {pkg.ignored ? 'Stop ignoring' : 'Ignore'}
        </button>
        {holdable && (
          <button type="button" onClick={() => onHold(pkg)} disabled={disabled} className={`${secondaryButton} h-fit shrink-0`}
            aria-label={`${pkg.risk === 'pinned' ? 'Release' : 'Hold'} ${pkg.name}`}
            title={pkg.risk === 'pinned' ? 'brew unpin: allow upgrades again' : 'brew pin: Homebrew skips it, also in a terminal'}>
            {pkg.risk === 'pinned' ? <Unlock size={13} /> : <Lock size={13} />}
            {pkg.risk === 'pinned' ? 'Release' : 'Hold'}
          </button>
        )}
      </div>
    </li>
  );
}

/**
 * Settings › Software › Homebrew (macOS): outdated packages with what each upgrade
 * risks for PortOS, upgrades with live progress, Hold (`brew pin`) for packages
 * PortOS depends on, and the post-upgrade check-and-repair. Renders nothing where
 * Homebrew is not supported.
 */
export default function HomebrewUpgrades({ className = '', refreshNonce = 0, onActivity }) {
  const { data, error, refetch, updateData } = useSocketResource(readStatus, { events: EVENTS });
  const [selected, setSelected] = useState(null);
  const [savingIgnore, setSavingIgnore] = useState(false);
  const [checking, setChecking] = useState(false);
  const [starting, setStarting] = useState(false);
  const [liveLines, setLiveLines] = useState([]);
  const [showFullLog, setShowFullLog] = useState(false);
  // A 409 warning the owner can go ahead past: { message, retry }.
  const [prompt, setPrompt] = useState(null);
  const running = Boolean(data?.job) || starting;
  const log = mergeSoftwareJobLines(data?.job ? data.job.lines : data?.lastRun?.lines, liveLines, LOG_KEEP);

  useEffect(() => {
    const onProgress = (frame = {}) => {
      if (!frame.message) return;
      setLiveLines((lines) => mergeSoftwareJobLines(lines, [frame], LOG_KEEP));
      if (frame.event === 'complete') toast.success(frame.message);
      else if (frame.event === 'error') toast.error(frame.message);
    };
    const stopPROGRESSEVENT = subscribeSocketEvent(PROGRESS_EVENT, onProgress);
    return () => stopPROGRESSEVENT();
  }, []);

  const packages = data?.packages || [];
  const checkRef = useRef(async () => {});
  const refreshState = useRef(null);
  const retryingFailedRead = useRef(false);
  refreshState.current = { data, error };
  const actionableCount = packages.filter(selectable).length;
  useEffect(() => {
    onActivity?.({ outdated: data?.supported ? actionableCount : 0, checking: checking || savingIgnore });
  }, [data?.supported, actionableCount, checking, savingIgnore, onActivity]);
  useEffect(() => {
    if (!refreshNonce) return;
    const current = refreshState.current;
    if (!current.data) {
      if (current.error) {
        retryingFailedRead.current = true;
        refetch();
      }
      return;
    }
    if (retryingFailedRead.current) {
      retryingFailedRead.current = false;
      return;
    }
    if (!current.data.supported) return;
    checkRef.current();
  }, [refreshNonce, data?.supported, refetch]);
  // The selection follows the list until the owner changes it.
  const chosen = selected ?? preselected(packages);
  const chosenNames = [...new Set(packages.filter(pkg => chosen.has(keyFor(pkg)) && selectable(pkg)).map(pkg => pkg.name))];

  if (!data) {
    return error ? <ListLoadError what="Homebrew" error={error} onRetry={refetch} className={className} /> : null;
  }
  if (!data.supported) return null;

  const start = async (launch, acknowledgements = {}) => {
    setPrompt(null);
    setStarting(true);
    const result = await launch({ silent: true, ...acknowledgements }).catch((err) => {
      if (err?.code === 'HOMEBREW_UPGRADE_RISK' || err?.code === 'SYSTEM_BUSY') {
        const key = err.code === 'SYSTEM_BUSY' ? 'acknowledgeBusy' : 'acknowledgeRisk';
        setPrompt({ message: err.message, retry: () => start(launch, { ...acknowledgements, [key]: true }) });
      } else {
        toast.error(err?.message || 'Homebrew job failed to start');
      }
      return null;
    });
    if (result?.started) await refetch();
    setStarting(false);
  };
  const upgrade = (names = chosenNames, acknowledgements) => start((opts) => upgradeHomebrewPackages(names, opts), acknowledgements);
  const repair = () => start((opts) => repairHomebrewFallout(opts));

  const checkNow = async () => {
    setChecking(true);
    const fresh = await getHomebrewStatus({ fresh: true }).catch(() => null);
    if (fresh) { updateData(fresh); setSelected(null); }
    setChecking(false);
  };
  checkRef.current = checkNow;

  const selectSafe = () => setSelected(new Set(packages.filter(pkg => pkg.risk === 'safe' && !pkg.ignored).map(keyFor)));
  const breakingNames = packages.filter((pkg) => pkg.risk === 'breaking' && pkg.kind === 'formula').map((pkg) => pkg.name);
  const holdBreaking = async () => {
    if (!breakingNames.length) return;
    const result = await holdHomebrewPackages(breakingNames, true).catch(() => null);
    if (!result) return;
    toast.success(`Held ${breakingNames.join(', ')}`);
    refetch();
  };

  const toggle = (name) => setSelected(() => {
    const next = new Set(chosen);
    if (next.has(name)) next.delete(name); else next.add(name);
    return next;
  });

  const ignore = async (pkg) => {
    setPrompt(null);
    setSavingIgnore(true);
    try {
      const { ignored } = await setHomebrewIgnored({ name: pkg.name, kind: pkg.kind, ignored: !pkg.ignored }, { silent: true });
      updateData(current => current && ({ ...current, packages: (current.packages || []).map(row => keyFor(row) === keyFor(pkg) ? { ...row, ignored } : row) }),
        { reconcilePending: true });
      // Don't upgrade it in this session merely because it was unignored.
      setSelected(current => {
        const next = new Set(current ?? chosen);
        next.delete(keyFor(pkg));
        return next;
      });
    } catch (error) {
      toast.error(error?.message || 'Could not save the Homebrew preference.');
    } finally {
      setSavingIgnore(false);
    }
  };

  const hold = async (pkg) => {
    const holding = pkg.risk !== 'pinned';
    const result = await holdHomebrewPackages([pkg.name], holding).catch(() => null);
    if (!result) return;
    toast.success(`${pkg.name} ${holding ? 'held' : 'released'}`);
    refetch();
  };

  const counts = Object.keys(RISKS)
    .map((risk) => [risk, packages.filter((pkg) => pkg.risk === risk).length])
    .filter(([, count]) => count > 0);
  const failedChecks = (data.lastRun?.results || []).filter((result) => !result.ok);
  const shownLog = showFullLog ? log : log.slice(-LOG_LINES);
  const checkpointRetry = data.lastRun?.checkpointRetry;
  const canRetryWithoutCheckpoint = checkpointRetry?.length === chosenNames.length
    && checkpointRetry.every((name) => chosenNames.includes(name));

  return (
    <section className={`@container/brew min-w-0 overflow-hidden rounded-lg border border-port-border bg-port-card ${className}`}>
      <div className="flex flex-wrap items-center gap-2 border-b border-port-border px-3 py-2">
        <h3 className="text-xs font-medium uppercase tracking-wide text-port-text-muted">Homebrew</h3>
        {counts.map(([risk, count]) => <Pill key={risk} tone={RISKS[risk].tone} size="xs">{formatCount(count)} {RISKS[risk].label.toLowerCase()}</Pill>)}
        <div className="ml-auto flex flex-wrap gap-2">
          <button type="button" onClick={repair} disabled={running} className={secondaryButton}>
            <Wrench size={13} /> Check &amp; repair
          </button>
          <button type="button" onClick={checkNow} disabled={checking || running || savingIgnore} className={secondaryButton}>
            <RefreshCw size={13} className={checking ? 'animate-spin' : undefined} /> Check Homebrew
          </button>
        </div>
      </div>

      {data.problems?.length > 0 && (
        <div className="space-y-2 border-b border-port-border bg-port-error/10 px-3 py-2">
          <div role="alert" className="space-y-2">
            {data.problems.map((problem) => (
              <div key={problem.id} className="text-xs">
                <p className="font-medium text-port-error break-words">{problem.label}</p>
                {problem.detail && <p className="font-mono text-port-text-muted break-words">{problem.detail}</p>}
                <p className="text-port-text/85">{problem.repair}</p>
              </div>
            ))}
          </div>
          <button type="button" onClick={repair} disabled={running} className={primaryButton}>
            {running ? <BrailleSpinner /> : <Wrench size={13} />} Repair
          </button>
        </div>
      )}

      {prompt && (
        <div className="flex flex-wrap items-center gap-2 border-b border-port-border bg-port-warning/10 px-3 py-2 text-xs text-port-warning">
          <span role="alert" className="min-w-0 flex-1 break-words">{prompt.message}</span>
          <button type="button" onClick={prompt.retry} className="min-h-[32px] rounded border border-port-warning/50 px-2 hover:bg-port-warning/20">Go ahead anyway</button>
          <button type="button" onClick={() => setPrompt(null)} className="min-h-[32px] px-2 text-port-text-muted hover:text-port-text">Cancel</button>
        </div>
      )}

      {(running || log.length > 0) && (
        <div className="space-y-0.5 border-b border-port-border px-3 py-2 font-mono text-xs">
          {running && (
            <p role="status" className="flex items-center gap-2 text-port-accent">
              <span aria-hidden="true"><BrailleSpinner /></span>
              {data.job?.kind === 'repair' ? 'Checking and repairing…' : `Upgrading${data.job?.current ? ` ${data.job.current}` : ''}…`}
            </p>
          )}
          <div role="log" aria-label="Homebrew job log" className="space-y-0.5">
            {shownLog.map((frame, index) => (
              <p key={`${frame.jobId}-${frame.sequence ?? log.length - shownLog.length + index}`} className={`break-words ${frame.status === 'error' ? 'text-port-error' : 'text-port-text-muted'}`}>{frame.message}</p>
            ))}
          </div>
          {log.length > LOG_LINES && (
            <button type="button" onClick={() => setShowFullLog((open) => !open)} aria-expanded={showFullLog} className="min-h-[32px] text-port-accent hover:text-port-text">
              {showFullLog ? 'Hide full log' : `Show full log (${log.length} lines)`}
            </button>
          )}
        </div>
      )}

      {!running && failedChecks.length > 0 && (
        <div className="border-b border-port-border px-3 py-2 text-xs">
          <div role="alert">
            {failedChecks.map((result) => <p key={result.id} className="text-port-error break-words">{result.label}: {result.detail}</p>)}
          </div>
          {canRetryWithoutCheckpoint && (
            <button type="button" onClick={() => upgrade(chosenNames, { acknowledgeRisk: true })} className={secondaryButton}>
              Allow upgrade if checkpoint fails
            </button>
          )}
        </div>
      )}

      {packages.length === 0
        ? <p className="px-3 py-3 text-xs text-port-text-muted">Everything Homebrew manages is up to date.</p>
        : (
          <>
            {/* Wide (Homebrew below the inventory): packages fill two columns. */}
            <ul className="divide-y divide-port-border/60 @4xl/brew:columns-2 @4xl/brew:gap-0 @4xl/brew:[&>li]:break-inside-avoid">
              {packages.map((pkg) => (
                <PackageRow key={keyFor(pkg)} pkg={pkg} checked={chosen.has(keyFor(pkg)) && selectable(pkg)}
                  disabled={running || savingIgnore || checking} onToggle={toggle} onHold={hold} onIgnore={ignore} />
              ))}
            </ul>
            <div className="flex flex-wrap items-center gap-2 border-t border-port-border px-3 py-2">
              <button type="button" onClick={() => upgrade()} disabled={running || savingIgnore || chosenNames.length === 0} className={primaryButton}>
                {running ? <BrailleSpinner /> : <ArrowUpCircle size={13} />} Upgrade {formatCount(chosenNames.length)}
              </button>
              <button type="button" onClick={selectSafe} disabled={running} className={secondaryButton}>Select safe</button>
              <button type="button" onClick={() => setSelected(new Set())} disabled={running} className={secondaryButton}>Clear</button>
              <button type="button" onClick={holdBreaking} disabled={running || breakingNames.length === 0} className={secondaryButton}>Hold all breaking</button>
              <span className="text-xs text-port-text-muted">PortOS checks its database and command-line tools after upgrading.</span>
            </div>
          </>
        )}
      {data.checkedAt && <p className="px-3 pb-2 text-right text-xs text-port-text-muted">Checked {formatDateTime(data.checkedAt)}</p>}
    </section>
  );
}
