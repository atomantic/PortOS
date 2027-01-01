/** Compare the sources of two versions of a research report, for the change view and the notification alike. */

// A fragment names a place on the page, not another page.
const addressOf = (source) => source.url.replace(/#.*$/, '');

/**
 * @param {Array<{ url: string }>} before
 * @param {Array<{ url: string }>} after
 * @returns {{ added: object[], removed: object[] }} sources by address, each address once
 */
export function compareSources(before, after) {
  const missingFrom = (others, sources) => {
    const seen = new Set(others.map(addressOf));
    return sources.filter((source) => !seen.has(addressOf(source)) && seen.add(addressOf(source)));
  };
  return { added: missingFrom(before, after), removed: missingFrom(after, before) };
}
