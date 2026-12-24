/**
 * The ONE place a manual "Run Now" outcome becomes user-visible copy (#7529).
 * Both consumers (the commission list and the detail page) call it so they can
 * never drift on the case that matters here: a fire whose run-history write
 * failed.
 *
 * That case used to be invisible. The scheduler returned `status: 'started'`
 * with `run: null` and both pages toasted an unconditional success promising the
 * render would show up — but the commission's render history is derived from
 * PERSISTED run ids, so nothing ever appeared there and no rating control
 * existed. The project was real and running the whole time; only its bookkeeping was lost.
 * `historyWarning` is the server saying exactly that, so the toast says it too
 * and hands over the project link, which is the only surviving route to the work.
 */

import { ExternalLink, TriangleAlert } from '../icons';
import { Link } from '../../lib/router/index.js';

import toast from '../ui/Toast';
import RunReason, { reasonPage } from './RunReason.jsx';

// Long enough to read two lines and click the link, matching the app's other
// actionable render-prop toasts.
const WARNING_DURATION_MS = 12000;

const WARNING_LABEL = 'Run history not saved';

/** The failure line for a non-started outcome — what the plain toasts carried. */
function failureSummary(result) {
  if (result?.status === 'skipped') return `Run skipped: ${result.reason}`;
  return `Run failed: ${result?.error || 'unknown error'}`;
}

/** A run that made nothing, with a link when its reason names the page that changes it. */
function toastProblem(result) {
  const summary = failureSummary(result);
  if (!reasonPage(summary)) {
    toast.error(summary);
    return;
  }
  toast.error((t) => <span><RunReason reason={summary} onFollow={() => toast.dismiss(t.id)} /></span>, { duration: WARNING_DURATION_MS, copyText: summary });
}

/** `reason` says why a finished set is not all it should be, such as a pause. */
function toastSketches({ sketchIds: { length: count }, rendering, reason }) {
  const summary = [
    `${count} new ${count === 1 ? 'sketch' : 'sketches'}`, rendering && 'Renders finish on their own', reason,
  ].filter(Boolean).join('. ');
  (reason ? toast.warning : toast.success)(summary);
}

function HistoryWarningToast({ t, projectId, outcome }) {
  const link = projectId ? `/creative-director/${encodeURIComponent(projectId)}` : null;
  const description = outcome === 'started'
    ? 'Generation started, but this run could not be written to the commission’s history, so it will not show up in the render history.'
    : outcome === 'completed'
      ? 'The sketches were made, but this run was not recorded in the commission’s history.'
      : `This run was ${outcome}, but the outcome could not be written to the commission’s history.`;
  return (
    <div className="flex items-start gap-2">
      <TriangleAlert className="w-4 h-4 mt-0.5 shrink-0 text-amber-400" aria-hidden="true" />
      <div className="text-sm">
        <p className="font-medium text-gray-100">{WARNING_LABEL}</p>
        <p className="text-gray-400">
          {description}
        </p>
        {link ? (
          <Link
            to={link}
            onClick={() => toast.dismiss(t.id)}
            className="inline-flex items-center gap-1 mt-1 text-port-accent hover:underline"
          >
            Open the project <ExternalLink className="w-3 h-3" aria-hidden="true" />
          </Link>
        ) : null}
      </div>
    </div>
  );
}

/**
 * Toast a manual-run outcome.
 *
 * With a `historyWarning` the warning REPLACES the normal line rather than
 * stacking beneath it: the success line's promise ("its render appears below")
 * is the precise thing that is no longer true, and two toasts for one click
 * would just race the dedup window. A degraded skip/fail still reports its
 * reason as a plain toast alongside — that information is independent of the
 * ledger and losing it would trade one blind spot for another.
 *
 * @param {object|null} result - the `/run` response body
 * @param {string} startedMessage - the success copy when history persisted
 */
export function toastRunOutcome(result, startedMessage) {
  const warning = result?.historyWarning;
  if (!warning) {
    if (result?.status === 'completed') toastSketches(result);
    else if (result?.status === 'started') toast.success(startedMessage);
    else toastProblem(result);
    return;
  }
  // The reason a skip/fail happened is not what the ledger lost — keep it.
  if (result?.status === 'completed') { if (result.reason) toastSketches(result); }
  else if (result?.status !== 'started') toastProblem(result);
  toast((t) => (
    <HistoryWarningToast
      t={t}
      projectId={warning.projectId || result?.projectId || null}
      outcome={warning.outcome || result?.status || 'started'}
    />
  ), { duration: WARNING_DURATION_MS, icon: null, label: WARNING_LABEL });
}
