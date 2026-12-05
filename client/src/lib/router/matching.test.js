// @vitest-environment node
import { expect, it, vi } from 'vitest';
import { matchRoutes } from './matching.js';

it('flattens and compiles one branch list per route array and matches each location independently', () => {
  const item = { path: '/items/:id' };
  const list = { path: '/items/all' };
  const routes = [item, list];
  const scan = vi.spyOn(routes, 'forEach');

  expect(matchRoutes(routes, '/items/first')?.[0]).toMatchObject({ route: item, params: { id: 'first' } });
  expect(matchRoutes(routes, '/items/all')?.[0]).toMatchObject({ route: list, params: {} });
  expect(matchRoutes(routes, '/items/second')?.[0].params).toEqual({ id: 'second' });
  expect(matchRoutes(routes, '/missing')).toBeNull();
  expect(scan).toHaveBeenCalledTimes(1);

  const replacement = [item];
  expect(matchRoutes(replacement, '/items/all')?.[0]).toMatchObject({ route: item, params: { id: 'all' } });
});
