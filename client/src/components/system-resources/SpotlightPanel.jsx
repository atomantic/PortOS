import { useState } from 'react';
import { AlertTriangle, CheckCircle2, Copy, ExternalLink, FolderSearch, RefreshCw } from '../icons';
import Banner from '../ui/Banner';
import Pill from '../ui/Pill';
import { checkSpotlightIndexing } from '../../services/apiSystem.js';
import { copyToClipboard } from '../../lib/clipboard.js';
import { formatCount } from '../../lib/formatters';

/**
 * Whether macOS Spotlight is indexing the code and data folders PortOS works in. Agent worktrees,
 * node_modules and model runtimes churn millions of files, and indexing them keeps mds busy. The
 * check only reads the index (server/lib/spotlightIndexing.js explains why it cannot read the
 * exclusion list); the fix is a Search Privacy entry the operator adds in System Settings on the PortOS
 * host, so the panel warns and points there and never blocks anything.
 */
export default function SpotlightPanel() {
  const [result, setResult] = useState(null);
  const [checking, setChecking] = useState(false);

  const runCheck = async () => {
    if (checking) return;
    setChecking(true);
    const next = await checkSpotlightIndexing().catch(() => null);
    setChecking(false);
    if (next) setResult(next);
  };

  const indexed = result?.supported ? result.dirs.filter((dir) => dir.indexedCount > 0) : [];
  const unknown = result?.supported ? result.dirs.filter((dir) => dir.indexedCount === null) : [];
  // The exact indexed folders are the default fix. A shared parent is only an optional shortcut:
  // being below home does not make it a code folder, so it may hold files the user wants found.
  const fixPaths = indexed.map((dir) => dir.path);
  const coverPath = result?.coverPath && indexed.length > 1 && !fixPaths.includes(result.coverPath) ? result.coverPath : null;
  const totalIndexed = indexed.reduce((sum, dir) => sum + dir.indexedCount, 0);

  return (
    <section className="rounded-2xl border border-port-border bg-port-card p-5" aria-labelledby="spotlight-panel-heading">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h3 id="spotlight-panel-heading" className="flex items-center gap-2 font-semibold text-white">
            <FolderSearch size={16} className="text-port-accent" /> Spotlight indexing
          </h3>
          <p className="mt-1 text-xs text-gray-500">Code checkouts, agent worktrees and coding-agent session folders should be excluded so Spotlight doesn't churn through them.</p>
        </div>
        <button
          type="button"
          onClick={runCheck}
          disabled={checking}
          className="inline-flex min-h-[40px] shrink-0 items-center justify-center gap-2 rounded-lg border border-port-border px-3 py-2 text-sm text-gray-300 transition-colors hover:bg-port-border/40 disabled:opacity-50"
        >
          <RefreshCw size={14} className={checking ? 'animate-spin' : ''} />
          {checking ? 'Checking…' : result ? 'Check again' : 'Check'}
        </button>
      </div>

      {result && !result.supported && <p className="mt-3 text-sm text-gray-400">Spotlight is macOS only; nothing to check on this machine.</p>}

      {result?.supported && (
        <div className="mt-4 space-y-3">
          {indexed.length > 0 ? (
            <Banner tone="warning" icon={AlertTriangle}>
              Spotlight has indexed {formatCount(totalIndexed)} items in your code and agent folders. On the Mac running PortOS, open System Settings → Spotlight → Search Privacy, click + and add:
            </Banner>
          ) : unknown.length === 0 && (
            <Banner tone="success" icon={CheckCircle2}>Spotlight isn't indexing your code or agent folders.</Banner>
          )}

          {indexed.length > 0 && (
            <div className="space-y-2">
              {fixPaths.map((path) => <CopyablePath key={path} path={path} />)}
              {coverPath && (
                <>
                  <p className="text-xs text-gray-400">Or add one parent folder instead. It also hides everything else inside it from Spotlight, so use it only if that folder holds just code:</p>
                  <CopyablePath path={coverPath} />
                </>
              )}
              <a
                href={result.settingsUrl}
                className="inline-flex min-h-[40px] items-center justify-center gap-2 rounded-lg bg-port-accent/20 px-4 py-2 text-sm text-port-accent hover:bg-port-accent/30"
              >
                <ExternalLink size={14} /> Open Spotlight settings
              </a>
              <p className="text-xs text-gray-500">The settings link opens settings on the device you're browsing from, so it only helps when that is the Mac running PortOS. In the file picker, Cmd+Shift+G pastes a path, including hidden folders like ~/.claude.</p>
            </div>
          )}

          <FolderGroup title="Code" dirs={result.dirs.filter((dir) => dir.kind !== 'tool')} />
          <FolderGroup title="Agent tools" dirs={result.dirs.filter((dir) => dir.kind === 'tool')} />
        </div>
      )}
    </section>
  );
}

function CopyablePath({ path }) {
  return (
    <div className="flex items-center gap-2">
      <code className="min-w-0 flex-1 break-all rounded border border-port-border bg-port-bg px-2 py-1.5 text-xs text-gray-200">{path}</code>
      <button
        type="button"
        onClick={() => copyToClipboard(path, 'Path copied')}
        aria-label={`Copy ${path}`}
        className="inline-flex min-h-[40px] min-w-[40px] shrink-0 items-center justify-center rounded-lg border border-port-border bg-port-bg text-gray-200 hover:border-port-accent pointer-coarse:min-h-11 pointer-coarse:min-w-11"
      >
        <Copy size={14} />
      </button>
    </div>
  );
}

function FolderGroup({ title, dirs }) {
  if (!dirs.length) return null;
  return (
    <div>
      <h4 className="text-xs font-medium uppercase tracking-wide text-gray-500">{title}</h4>
      <ul className="divide-y divide-port-border/60 text-sm">
        {dirs.map((dir) => (
          <li key={dir.path} className="flex items-center gap-3 py-2">
            <div className="min-w-0 flex-1">
              <div className="text-gray-200">{dir.label}</div>
              <div className="truncate font-mono text-[11px] text-gray-500" title={dir.path}>{dir.path}</div>
            </div>
            {dir.indexedCount === null
              ? <Pill tone="note" size="xs" bordered={false}>couldn't check</Pill>
              : dir.indexedCount > 0
                ? <Pill tone="warning" size="xs" bordered={false}>{formatCount(dir.indexedCount)} indexed</Pill>
                : <Pill tone="success" size="xs" bordered={false}>excluded</Pill>}
          </li>
        ))}
      </ul>
    </div>
  );
}
