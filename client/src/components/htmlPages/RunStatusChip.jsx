import { LoaderCircle } from '../icons';

/**
 * Status badge for one HTML Pages run, shared by HTML Pages and the Code
 * Animation benchmark panel so both name the same run the same way.
 */

const STATUS = {
  queued: { label: 'Queued', cls: 'bg-port-border text-gray-300' },
  generating: { label: 'Generating', cls: 'bg-port-accent/15 text-port-accent' },
  complete: { label: 'Complete', cls: 'bg-port-success/15 text-port-success' },
  failed: { label: 'Failed', cls: 'bg-port-error/15 text-port-error' },
};
export const isActiveRun = (run) => run.status === 'queued' || run.status === 'generating';

// "Complete" is the generation finishing, which says nothing about whether the pages are usable, so a finished run is labelled by what its pages scored.
const FINISHED_BY_VERDICT = {
  partial: { label: 'Partial', cls: 'bg-port-warning/15 text-port-warning' },
  failed: { label: 'No usable pages', cls: 'bg-port-error/15 text-port-error' },
};

export default function RunStatusChip({ run }) {
  const meta = (run.status === 'complete' && FINISHED_BY_VERDICT[run.detail?.verdict]) || STATUS[run.status] || STATUS.failed;
  return (
    <span className={`inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-[11px] ${meta.cls}`}>
      {isActiveRun(run) && <LoaderCircle size={11} className="animate-spin" aria-hidden="true" />}
      {meta.label}{run.status === 'generating' ? ` ${run.progress?.done ?? 0}/${run.progress?.total ?? run.pageCount}` : ''}
    </span>
  );
}
