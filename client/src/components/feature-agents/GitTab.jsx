import { GitBranch } from '../icons';

export default function GitTab({ agent }) {
  const git = agent.git || {};

  return (
    <div className="space-y-6 max-w-2xl">
      <div className="bg-port-card border border-port-border rounded-xl p-5">
        <div className="flex items-center gap-2 mb-4">
          <GitBranch size={16} className="text-port-accent" />
          <h2 className="text-sm font-medium text-port-text-muted uppercase tracking-wider">Branch Info</h2>
        </div>
        <p className="text-sm text-port-text-muted">
          Each new run starts from the app’s default branch in its own worktree. PR creation,
          merge policy, and cleanup follow the app’s Workflow settings.
        </p>
        {agent.recentRuns?.[0]?.branchName && (
          <p className="mt-3 text-sm text-port-text-muted">
            Latest run: <span className="font-mono break-all">{agent.recentRuns[0].branchName}</span>
          </p>
        )}
        {git.branchName && (
          <p className="mt-3 text-sm text-port-text-muted">
            Previous shared branch: <span className="font-mono break-all">{git.branchName}</span>.
            New runs do not reuse it.
          </p>
        )}
      </div>
    </div>
  );
}
