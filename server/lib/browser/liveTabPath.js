/** Builds the page address of the live view of one PortOS Browser tab, for links from errors, notifications and the tab list. */

/**
 * `site` is the address the page offers to open again when the tab is closed.
 * `request` names the tab a help request was made for, once its site is open in another tab.
 * `control` requests immediate tab control once the live view is ready and no other viewer holds it.
 */
export function liveTabPath(targetId, { site, request, control } = {}) {
  const query = new URLSearchParams({
    ...(site && { site }),
    ...(request && { request }),
    ...(control && { control: '1' }),
  }).toString();
  return `/browser/live/${encodeURIComponent(targetId)}${query && `?${query}`}`;
}
