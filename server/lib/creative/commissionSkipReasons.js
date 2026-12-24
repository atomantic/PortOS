/**
 * Why a Creative Commission run was skipped: one sentence that says what to change, and the page to change it on.
 *
 * The run stores the sentence, so its history, the toast, the commission list and the notification read the same.
 */
import { expandPageToken, getNavPageForPath } from '../navManifest.js';

// code → [sentence, page]. `{page}` is the name of that page.
const REASONS = {
  'governance-unavailable': ['PortOS could not read the Chief of Staff settings, so it made nothing. The next run tries again.'],
  'autonomy-off': ['Creative work is turned off. Set Creative orchestrator to Execute in {page}.', '/cos/config'],
  'autonomy-dry-run': ['Creative work is on dry run, so nothing is made. Set Creative orchestrator to Execute in {page}.', '/cos/config'],
  'budget-unavailable': ['PortOS could not read what the Chief of Staff used today, so it made nothing. The next run tries again.'],
  budget: ['Today’s Chief of Staff budget is used up. The next run tries again, or raise the limit in {page}.', '/cos/config'],
  'unknown-ability': ['This version of PortOS cannot make what this commission asks for. Choose another creative output on the commission, or update PortOS.'],
  'taste-source-unavailable': ['Your Digital Twin knows no music for the listening window of this commission. Press Recompute in {page}, or choose another window on the commission.', '/digital-twin/taste'],
  'music-engine-unavailable': ['The music engine for this commission is not ready on this machine. Set one up in {page}, or choose another one if the commission names one.', '/music/generate'],
  'music-model-unavailable': ['The music model of this commission is not installed. Install it in {page}, or choose another one on the commission.', '/music/generate'],
};

/** Every skip a commission run has a code for. */
export const COMMISSION_SKIP_CODES = Object.freeze(Object.keys(REASONS));

/** The sentence for a code. Throws for a code without one, so a bare code never reaches the user. */
export function commissionSkipReason(code) {
  if (!Object.hasOwn(REASONS, code)) throw new Error(`Commission skip "${code}" has no sentence in commissionSkipReasons.js`);
  const [text, manageUrl] = REASONS[code];
  return expandPageToken(text, { manageUrl });
}

/** `{ path, name }` of each page a reason sends the user to, with the name as the sentence writes it. */
export const COMMISSION_REASON_PAGES = Object.freeze(
  [...new Set(Object.values(REASONS).map(([, path]) => path).filter(Boolean))].map((path) => ({ path, name: getNavPageForPath(path).breadcrumb })),
);
