/** Opens or finds the PortOS Browser tab where the user can sign in to a site, and returns its live view path. */

import { isCdpTab, matchesTargetOrigin } from '../../lib/cdpOriginMatch.js';
import { liveTabPath } from '../../lib/browser/liveTabPath.js';
import { isVitestRunner } from '../../lib/runtimeEnv.js';
import { isAuthPage, listCdpPages, navigateToUrl } from '../browserService.js';

// A site often sends its sign-in to another host, where its own address no longer finds the tab.
const openedTabs = new Map();

const addressOf = (url) => { const { origin, pathname } = new URL(url); return origin + pathname; };

/**
 * Order: the tab opened here before while it still shows the site or a sign-in page, a tab at exactly this
 * address, a new tab. Another tab of the same site stays alone: it can hold a filled draft.
 * Returns null when PortOS Browser cannot open it, so the caller's own error stands without a link.
 */
export async function signInTabPath(url, { list, open } = {}) {
  // A test that misses a double must not open tabs in the operator's browser.
  if (isVitestRunner() && !(list && open)) return null;
  try {
    const tabs = (await (list ?? listCdpPages)({ strict: true })).filter(isCdpTab);
    const before = tabs.find((tab) => tab.id === openedTabs.get(url) && (isAuthPage(tab) || matchesTargetOrigin(tab.url, url)));
    const tab = before ?? tabs.find((entry) => URL.canParse(entry.url) && addressOf(entry.url) === addressOf(url)) ?? await (open ?? navigateToUrl)(url);
    openedTabs.set(url, tab.id);
    return liveTabPath(tab.id, { site: url, control: true });
  } catch (error) {
    console.log(`🌐 No sign-in tab to link: ${error.message}`);
    return null;
  }
}
