import { runwayCreditsDetail } from '../lib/musicVideoStages.js';
import { formatCount, formatDateTime } from '../lib/formatters.js';

const STATUS_LABELS = { submitted: 'Submitted', succeeded: 'Finished', refunded: 'Refunded', unconfirmed: 'Unconfirmed' };
const creditsText = (credits) => (credits == null ? 'Not quoted' : `${formatCount(credits, { fallback: '0' })} credits`);

/** What this machine's Runway Creative generations were quoted; Runway's own billing page is authoritative. */
export default function RunwayCreativeCreditUsage({ usage }) {
  if (!usage?.recent?.length) return null;
  return (
    <section aria-labelledby="runway-credits-heading" className="space-y-2 rounded border border-port-border p-3 text-sm">
      <h3 id="runway-credits-heading" className="flex flex-wrap items-baseline gap-x-2 font-medium">
        Credits used on this computer
        <span>{creditsText(usage.used)}</span>
      </h3>
      <p className="text-port-muted">
        {runwayCreditsDetail(usage)}{usage.since ? ` · since ${formatDateTime(usage.since)}` : ''}. These are the quotes received at submit; Runway&apos;s billing page is the source of truth.
      </p>
      <details>
        <summary className="cursor-pointer">Recent generations</summary>
        <ul className="mt-2 space-y-1">
          {usage.recent.map((job) => (
            <li key={job.id} className="flex flex-wrap justify-between gap-x-3">
              <span className="min-w-0 break-words">{`${job.model} · ${job.kind} · ${STATUS_LABELS[job.status] ?? job.status} · ${formatDateTime(job.at)}`}</span>
              <span className="text-port-muted">{creditsText(job.credits)}</span>
            </li>
          ))}
        </ul>
      </details>
    </section>
  );
}
