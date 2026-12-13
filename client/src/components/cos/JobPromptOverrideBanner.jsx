import { Link } from '../../lib/router/index.js';

// A markdown job-skill override replaces the job's own prompt when it runs, so
// the prompt shown beside this banner is NOT what the job executes.
export default function JobPromptOverrideBanner({ job }) {
  if (!job?.promptOverride) return null;
  return (
    <div role="status" className="p-2 border rounded text-xs bg-port-warning/10 border-port-warning/30 text-port-warning">
      This job runs the markdown override, not the prompt below.{' '}
      <Link
        to={`/prompts/job-skills?skill=${encodeURIComponent(job.promptOverrideSkill)}`}
        className="underline hover:text-white"
      >
        Open the override
      </Link>
    </div>
  );
}
