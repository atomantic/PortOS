import { AlertTriangle, ExternalLink, GitBranch, Server } from '../../icons';
import { countText, describeForkUnsyncable, repositoryForkPushable } from '../../../lib/managedAppSources';
import { parseRepoUrl, repoBrowseUrl } from '../../../lib/repoUrl';
import { describeRepositorySourceStatus } from './repositorySourceStatus';

const statusTone = {
  current: 'bg-port-success/15 text-port-success',
  attention: 'bg-port-warning/15 text-port-warning',
  error: 'bg-port-error/15 text-port-error',
  unknown: 'bg-gray-500/15 text-gray-400',
};

function RepositorySourceLink({ repository, children }) {
  const { host, fullName } = repository || {};
  const parsed = host && fullName ? parseRepoUrl(`https://${host}/${fullName}`) : null;
  // A displayed repository identity must match the destination exactly; raw
  // remotes may use SSH, include credentials, or point at unsupported hosts.
  if (!parsed || parsed.host !== host || `${parsed.owner}/${parsed.repo}` !== fullName) {
    return <span className="rounded bg-port-card px-2 py-1">{children}</span>;
  }
  return (
    <a
      href={repoBrowseUrl(parsed)}
      target="_blank"
      rel="noopener noreferrer"
      className="inline-flex items-center gap-1 rounded bg-port-card px-2 py-1 text-port-accent underline underline-offset-2 hover:text-white focus-visible:outline focus-visible:outline-2 focus-visible:outline-port-accent"
    >
      {children}
      <ExternalLink size={12} aria-hidden="true" className="shrink-0" />
    </a>
  );
}

export default function RepositoryCard({ source }) {
  const status = describeRepositorySourceStatus(source);
  const isPrimary = source.id === 'primary';
  const originName = source.origin?.fullName || 'configured origin';
  const upstreamName = source.upstream?.fullName || 'canonical upstream';
  const local = source.localVsOrigin;
  const fork = source.forkVsUpstream;
  const showForkComparison = !isPrimary || repositoryForkPushable(source);
  const unsyncable = showForkComparison ? describeForkUnsyncable(source) : null;

  return (
    <section className="rounded-xl border border-port-border bg-port-bg/50 p-4" data-testid={`repository-source-${source.id}`}>
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <div className="flex items-center gap-2">
            {isPrimary ? <GitBranch size={17} className="text-port-accent" /> : <Server size={17} className="text-cyan-400" />}
            <h4 className="font-medium text-white">{source.label}</h4>
          </div>
          <p className="mt-1 text-xs text-gray-500">
            {isPrimary ? 'Application checkout' : 'Independent companion checkout · not a submodule'}
          </p>
        </div>
        <span className={`rounded-full px-2 py-1 text-xs font-medium ${statusTone[status.tone]}`}>
          {status.label}
        </span>
      </div>

      {source.present ? (
        <div className="mt-4 space-y-3 text-sm">
          <div className="flex flex-wrap items-center gap-2 text-gray-400">
            <code className="rounded bg-port-card px-2 py-1 text-xs text-gray-200">
              {source.branch || 'detached'} @ {source.shortHead || 'unknown'}
            </code>
            <span className={source.clean === false ? 'text-port-warning' : 'text-gray-500'}>
              {source.submodulesOnly ? 'submodules need updating' : source.clean === true ? 'clean checkout' : source.clean === false ? 'local changes' : 'worktree unknown'}
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-1.5 text-xs text-gray-400" aria-label={`${source.label} repository topology`}>
            <span className="rounded bg-port-card px-2 py-1">local checkout</span>
            <span aria-hidden="true">→</span>
            <RepositorySourceLink repository={source.origin}>
              {originName}{source.origin?.isFork ? ' (fork)' : ''}
            </RepositorySourceLink>
            {source.origin?.isFork && (
              <>
                <span aria-hidden="true">→</span>
                <RepositorySourceLink repository={source.upstream}>{upstreamName} (upstream)</RepositorySourceLink>
              </>
            )}
          </div>

          {local && (local.ahead > 0 || local.behind > 0) && (
            <p className="text-xs text-gray-400">
              Local checkout is {countText(local.behind, 'commit')} behind and {countText(local.ahead, 'commit')} ahead of {originName}.
            </p>
          )}
          {showForkComparison && fork?.available && (fork.ahead > 0 || fork.behind > 0) && (
            <p className={`text-xs ${fork.state === 'diverged' ? 'text-port-error' : 'text-gray-400'}`}>
              Fork is {countText(fork.behind, 'commit')} behind and {countText(fork.ahead, 'commit')} ahead of {upstreamName}.
            </p>
          )}
          {unsyncable && <p className="text-xs text-gray-500">{unsyncable}</p>}
          {source.remoteError && (
            <p role="status" className="flex items-start gap-1.5 text-xs text-port-warning">
              <AlertTriangle size={13} className="mt-0.5 shrink-0" />
              {source.remoteError}; the displayed remote revision may be stale.
            </p>
          )}
          {source.upstreamError && (
            <p role="status" className="text-xs text-gray-400">
              {source.upstreamError}; it is checked again on the next refresh.
            </p>
          )}
          {showForkComparison && fork?.error && (
            <p role="status" className="flex items-start gap-1.5 text-xs text-port-warning">
              <AlertTriangle size={13} className="mt-0.5 shrink-0" />
              {fork.error}; fork freshness is unknown.
            </p>
          )}
        </div>
      ) : (
        <p className="mt-4 text-sm text-port-error">{source.remoteError || 'Checkout not found'}</p>
      )}
    </section>
  );
}
