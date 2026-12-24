import { fireEvent, screen, within } from '@testing-library/react';

/**
 * One control, named once: `locator('Role', 'button', { name: 'Record' }, timelineRegion)`.
 * `get`, `getAll`, `find`, `findAll` and `click` look inside `region` (another locator) when given,
 * so a namesake elsewhere on the page breaks nothing. `query` and `queryAll` stay page-wide, so an
 * absence check cannot pass just because the control moved. Each takes a `within(...)` scope to
 * look there instead.
 */
export function locator(by, value, options, region) {
  const args = options === undefined ? [value] : [value, options];
  const run = (scope, prefix) => scope[`${prefix}By${by}`](...args);
  const inRegion = (prefix) => (scope) => run(scope ?? (region ? within(region.get()) : screen), prefix);
  const awaited = (prefix) => (scope) => (scope || !region
    ? run(scope ?? screen, prefix)
    : region.find().then((found) => run(within(found), prefix)));
  const anywhere = (prefix) => (scope = screen) => run(scope, prefix);
  const get = inRegion('get');
  return {
    get,
    getAll: inRegion('getAll'),
    find: awaited('find'),
    findAll: awaited('findAll'),
    query: anywhere('query'),
    queryAll: anywhere('queryAll'),
    click: (scope) => fireEvent.click(get(scope)),
  };
}
