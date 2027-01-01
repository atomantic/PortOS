/** Builds the page address of the live view of one PortOS Browser tab, for links from errors, notifications and the tab list. */

/**
 * `site` is the address the page offers to open again when the tab is closed.
 * `request` names the tab a help request was made for, once its site is open in another tab.
 */
export function liveTabPath(targetId, { site, request } = {}) {
  const query = new URLSearchParams({ ...(site && { site }), ...(request && { request }) }).toString();
  return `/browser/live/${encodeURIComponent(targetId)}${query && `?${query}`}`;
}
