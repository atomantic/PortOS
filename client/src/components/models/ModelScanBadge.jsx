import { useEffect, useState } from 'react';
import { ExternalLink, RefreshCw, Shield, ShieldAlert, ShieldCheck, ShieldQuestion } from '../icons';
import BrailleSpinner from '../BrailleSpinner';
import { timeAgo } from '../../lib/formatters.js';
import { getModelScan } from '../../services/apiLocalLlm.js';
import { modelScanKey } from '../../lib/modelScanKey.js';
import { useModelScans } from './ModelScanContext.jsx';

/**
 * A model's security-scan verdict, with its findings and chat templates one tap
 * away, and a Scan / Rescan button.
 *
 * `target` is the `{ repo, quant }` the scan is stored under and `request` the
 * body that runs it (a local-LLM `{ backend, modelId }` or the same target). A
 * model that is not on Hugging Face has no target and renders nothing. A
 * verdict never disables anything: the badge informs, the owner decides.
 *
 * `partial` (nothing found, but part of the target went unread) and a `stale`
 * record (it judged another revision than the one downloaded) never show as
 * clean; a stale warning or danger keeps its color.
 */

const VERDICT = {
  clean: { Icon: ShieldCheck, cls: 'text-port-success border-port-success/40 bg-port-success/10', label: () => 'Scan clean' },
  warn: { Icon: ShieldAlert, cls: 'text-port-warning border-port-warning/50 bg-port-warning/10', label: (s) => `${s.counts?.warn} scan warning${s.counts?.warn === 1 ? '' : 's'}` },
  danger: { Icon: ShieldAlert, cls: 'text-port-error border-port-error/50 bg-port-error/10', label: () => 'Scan: dangerous' },
  partial: { Icon: ShieldQuestion, cls: 'text-gray-300 border-port-border bg-port-border/30', label: () => 'Scan incomplete' },
  error: { Icon: ShieldQuestion, cls: 'text-gray-400 border-port-border bg-port-border/30', label: () => 'Scan failed' },
};
const STALE = { Icon: ShieldQuestion, cls: 'text-gray-300 border-port-border bg-port-border/30', label: () => 'Scan outdated' };
const shortSha = (sha) => String(sha).slice(0, 7);

function badgeMeta(scan) {
  const meta = VERDICT[scan.verdict] || VERDICT.error;
  if (!scan.stale) return meta;
  return ['warn', 'danger'].includes(scan.verdict) ? { ...meta, label: (s) => `${meta.label(s)} (outdated)` } : STALE;
}

const SEVERITY_CLS = { danger: 'text-port-error', warn: 'text-port-warning', info: 'text-gray-400' };
const SEVERITY_LABEL = { danger: 'Danger', warn: 'Warning', info: 'Note' };
const btn = 'px-2 py-0.5 pointer-coarse:min-h-11 text-[11px] rounded border flex items-center gap-1 disabled:opacity-50';

function ScanDetails({ scan, busy, onRescan }) {
  // Template text arrives with the detail read. `failed` is kept apart from an
  // empty answer so a failed read offers Retry instead of looking like "no text".
  const [templates, setTemplates] = useState(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let current = true;
    setTemplates(null);
    setFailed(false);
    if (!scan.templates?.length) return undefined;
    getModelScan(scan.key, { silent: true })
      .then((res) => { if (current) setTemplates(res?.scan?.templates ?? null); })
      .catch(() => { if (current) setFailed(true); });
    return () => { current = false; };
  }, [scan.key, scan.scannedAt, scan.templates?.length, attempt]);

  const scannedFiles = (scan.files || []).filter((f) => f.status === 'scanned').length;
  return (
    <div className="mt-1.5 w-full rounded border border-port-border bg-port-card p-2 space-y-2 text-xs">
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <span className="text-gray-500 min-w-0 break-words">
          Scanned {timeAgo(scan.scannedAt)}
          {scan.revision && ` · revision ${shortSha(scan.revision)}`}
          {` · ${scannedFiles} file${scannedFiles === 1 ? '' : 's'} read`}
          {scan.incomplete && ['warn', 'danger'].includes(scan.verdict) && ' · incomplete'}
        </span>
        <button type="button" onClick={onRescan} disabled={busy} className={`${btn} border-port-border text-gray-300 hover:bg-port-border/50`}>
          {busy ? <BrailleSpinner /> : <RefreshCw size={11} />}
          Rescan
        </button>
      </div>
      {scan.error && (
        <p role="status" className="text-gray-300 break-words">
          {scan.error}
          {scan.errorCode === 'HF_ACCESS' && (
            <a href={`https://huggingface.co/${scan.repo}`} target="_blank" rel="noopener noreferrer" className="ml-1 text-port-accent hover:underline inline-flex items-center gap-0.5">
              Open on Hugging Face <ExternalLink size={10} />
            </a>
          )}
        </p>
      )}
      {scan.stale && (
        <p role="status" className="text-gray-300 break-words">
          These results are for revision {shortSha(scan.revision)}, but the downloaded copy is revision {shortSha(scan.localRevision)}. Rescan to check the downloaded files.
        </p>
      )}
      {scan.verdict === 'partial' && (
        <p className="text-gray-400 break-words">Nothing suspicious was found, but part of this model was not read, so it is not verified.</p>
      )}
      {scan.verdict === 'clean' && !scan.stale && !scan.findings?.length && (
        <p className="text-gray-400">No hidden data after the weights, no suspicious template content and no risky files. A clean scan is not a guarantee.</p>
      )}
      {scan.findings?.length > 0 && (
        <ul className="space-y-1.5">
          {scan.findings.map((finding, index) => (
            <li key={`${finding.code}-${index}`} className="min-w-0">
              <span className={`font-medium ${SEVERITY_CLS[finding.severity] || 'text-gray-400'}`}>{SEVERITY_LABEL[finding.severity] || finding.severity}: </span>
              <span className="text-gray-200 break-words">{finding.message}</span>
              {finding.source && <span className="text-gray-500 break-all"> · {finding.source}</span>}
              {finding.excerpt && <code className="block mt-0.5 px-1.5 py-1 rounded bg-port-bg text-gray-400 font-mono text-[11px] whitespace-pre-wrap break-all">{finding.excerpt}</code>}
            </li>
          ))}
        </ul>
      )}
      {scan.notes?.map((note) => <p key={note} className="text-gray-500 break-words">{note}</p>)}
      {(scan.templates || []).map((template, index) => {
        const text = templates?.find((t) => t.sha256 === template.sha256)?.text;
        return (
          <details key={template.sha256} className="min-w-0">
            <summary className="cursor-pointer text-gray-400 hover:text-gray-200 break-all">
              Chat template {scan.templates.length > 1 ? index + 1 : ''} · {template.sources?.[0]} · {template.chars} chars
            </summary>
            {failed ? (
              <p role="status" className="mt-1 text-gray-400">
                The template text could not be loaded.
                <button type="button" onClick={() => setAttempt((n) => n + 1)} className={`${btn} ml-2 inline-flex border-port-border text-gray-300 hover:bg-port-border/50`}>Retry</button>
              </p>
            ) : text == null
              ? <BrailleSpinner text="Loading template" />
              : <pre className="mt-1 max-h-64 overflow-auto rounded bg-port-bg p-2 font-mono text-[11px] text-gray-300 whitespace-pre-wrap break-all">{text}{template.truncated ? '\n…' : ''}</pre>}
          </details>
        );
      })}
    </div>
  );
}

export default function ModelScanBadge({ target, request, itemName }) {
  const ctx = useModelScans();
  const [open, setOpen] = useState(false);
  if (!ctx || !target?.repo) return null;
  const key = modelScanKey(target);
  const scan = ctx.scans[key];
  const busy = ctx.pending.has(key);
  const named = (text) => (itemName ? `${text} ${itemName}` : undefined);
  const run = () => ctx.scan(key, target.repo, request || target);

  if (!scan) {
    return (
      <button
        type="button"
        onClick={run}
        disabled={busy}
        aria-label={named(busy ? 'Scanning' : 'Security scan')}
        title="Check this model's Hugging Face files for hidden data, poisoned chat templates and risky file types, without downloading the weights"
        className={`${btn} border-port-border text-gray-300 hover:bg-port-border/50`}
      >
        {busy ? <BrailleSpinner /> : <Shield size={11} />}
        {busy ? 'Scanning' : 'Security scan'}
      </button>
    );
  }
  const meta = badgeMeta(scan);
  return (
    <div className="w-full min-w-0">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        aria-label={named(meta.label(scan))}
        className={`${btn} ${meta.cls}`}
      >
        {busy ? <BrailleSpinner /> : <meta.Icon size={11} />}
        {meta.label(scan)}
      </button>
      {open && <ScanDetails scan={scan} busy={busy} onRescan={run} />}
    </div>
  );
}
