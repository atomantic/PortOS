import { Link } from '../../lib/router/index.js';
import { COMMISSION_REASON_PAGES } from '../../../../server/lib/creative/commissionSkipReasons.js';
import { PROVIDERS_PAGE_BREADCRUMB, PROVIDERS_PAGE_PATH } from '../../../../server/lib/navManifest.js';
import { MEDIA_SETTINGS_PATH } from './commissionForm.js';

const PAGES = [
  ...COMMISSION_REASON_PAGES,
  { path: PROVIDERS_PAGE_PATH, name: PROVIDERS_PAGE_BREADCRUMB },
  { path: '/settings/ai-assignments', name: 'AI Assignments' },
  { path: MEDIA_SETTINGS_PATH, name: 'Media Gen Settings' },
];

/** The page a run's reason sends the user to, or undefined. */
export const reasonPage = (reason) => PAGES.find(({ name }) => reason?.includes(name));

/** Why a run made nothing, with the page it names as a link. */
export default function RunReason({ reason, onFollow }) {
  const page = reasonPage(reason);
  if (!page) return reason;
  const at = reason.indexOf(page.name);
  return (
    <>
      {reason.slice(0, at)}
      <Link to={page.path} onClick={onFollow} className="text-port-accent underline">{page.name}</Link>
      {reason.slice(at + page.name.length)}
    </>
  );
}

/** Warns on an enabled commission whose next scheduled run the server already knows it will skip. */
export function NextRunProblem({ commission, className = '' }) {
  if (!commission.enabled || !commission.nextRunProblem) return null;
  return (
    <p className={`break-words text-port-warning ${className}`}>
      The next run will be skipped: <RunReason reason={commission.nextRunProblem} />
    </p>
  );
}
