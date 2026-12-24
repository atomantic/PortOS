import { useState } from 'react';
import { describe, expect, it } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import useUnsavedChangesGuard from '../../hooks/useUnsavedChangesGuard.js';
import { createMemoryHistory } from './history.js';
import { createMemoryRouter, RouterProvider } from './index.js';
import { createRouter } from './router.js';

// Several real unsaved-changes guards on one screen. Guards are listed oldest
// first: a later sibling registers later, so it is asked first.

function Editor({ name, startsDirty, onClose }) {
  const [dirty, setDirty] = useState(startsDirty);
  const { blocked, proceed, reset } = useUnsavedChangesGuard(dirty);
  return (
    <div>
      {onClose && <button type="button" onClick={onClose}>{`close ${name}`}</button>}
      {blocked && (
        <>
          <button type="button" onClick={() => { setDirty(false); proceed(); }}>{`discard ${name}`}</button>
          <button type="button" onClick={reset}>{`keep ${name}`}</button>
        </>
      )}
      <output>{`${name} ${dirty ? 'dirty' : 'clean'}`}</output>
    </div>
  );
}

function Screen({ guards }) {
  const [closed, setClosed] = useState([]);
  return Object.entries(guards)
    .filter(([name]) => !closed.includes(name))
    .map(([name, startsDirty]) => (
      <Editor key={name} name={name} startsDirty={startsDirty} onClose={() => setClosed((names) => [...names, name])} />
    ));
}

const routesFor = (guards) => [
  { path: '/before', element: <p>before</p> },
  { path: '/edit', element: <Screen guards={guards} /> },
  { path: '/away', element: <p>away</p> },
  { path: '/other', element: <p>other</p> },
];
const ENTRIES = { initialEntries: ['/before', '/edit', '/away'], initialIndex: 1 };

const setup = (guards) => {
  const router = createMemoryRouter(routesFor(guards), ENTRIES);
  render(<RouterProvider router={router} />);
  return router;
};

// The same screen over a history whose own `go()` lands only on `flush()`, like
// a browser's. `traverse` is the user's Back/Forward and lands immediately.
const setupDeferred = (guards, entries) => {
  const history = createMemoryHistory(entries);
  const traverse = history.go;
  const queued = [];
  history.go = (delta) => queued.push(delta);
  // A browser fires no popstate for a traversal that goes nowhere.
  const listen = history.listen;
  history.listen = (fn) => listen((update) => { if (update.delta !== 0) fn(update); });
  const router = createRouter({ history, routes: routesFor(guards) });
  render(<RouterProvider router={router} />);
  return {
    router,
    traverse: (delta) => act(async () => traverse(delta)),
    flush: async () => {
      while (queued.length) await act(async () => traverse(queued.shift()));
    },
  };
};

const go = (router, to, opts) => act(async () => { await router.navigate(to, opts); });
const click = (label) => act(async () => { fireEvent.click(screen.getByText(label)); });
const asked = () => screen.queryAllByText(/^keep /).map((button) => button.textContent.replace('keep ', ''));
const path = (router) => router.state.location.pathname;

const NAVIGATIONS = [
  { label: 'PUSH', to: '/other', target: '/other', back: '/edit', forward: null },
  { label: 'REPLACE', to: '/other', opts: { replace: true }, target: '/other', back: '/before', forward: '/away' },
  { label: 'Back', to: -1, target: '/before', back: null, forward: '/edit' },
  { label: 'Forward', to: 1, target: '/away', back: '/edit', forward: null },
];

// Walk one step each way from the destination to show the entries kept their order.
const expectNeighbors = async (router, { target, back, forward }) => {
  for (const [delta, neighbor] of [[-1, back], [1, forward]]) {
    if (!neighbor) continue;
    await go(router, delta);
    expect(path(router)).toBe(neighbor);
    // The editor remounts dirty; only its own path matters here.
    if (neighbor === '/edit') return;
    await go(router, -delta);
    expect(path(router)).toBe(target);
  }
};

describe.each(NAVIGATIONS)('several unsaved-changes guards on $label', (navigation) => {
  const { to, opts, target } = navigation;

  it('asks an older dirty guard behind a newer clean one', async () => {
    const router = setup({ older: true, newer: false });
    await go(router, to, opts);
    expect(asked()).toEqual(['older']);
    expect(path(router)).toBe('/edit');
    await click('discard older');
    expect(path(router)).toBe(target);
    await expectNeighbors(router, navigation);
  });

  it('asks every dirty guard newest first, one at a time, then runs the navigation', async () => {
    const router = setup({ oldest: true, middle: true, newest: true });
    await go(router, to, opts);
    for (const name of ['newest', 'middle', 'oldest']) {
      expect(asked()).toEqual([name]);
      expect(path(router)).toBe('/edit');
      await click(`discard ${name}`);
    }
    expect(path(router)).toBe(target);
    await expectNeighbors(router, navigation);
  });

  it('cancels the whole navigation on reset, and a later one asks the passed guards again', async () => {
    const router = setup({ oldest: true, middle: true, newest: true });
    await go(router, to, opts);
    await click('keep newest');
    expect(asked()).toEqual([]);
    expect(path(router)).toBe('/edit');

    await go(router, to, opts);
    await click('discard newest');
    await click('keep middle');
    expect(asked()).toEqual([]);
    expect(path(router)).toBe('/edit');
    expect([...router.state.blockers.values()].map((blocker) => blocker.state)).toEqual(['unblocked', 'unblocked', 'unblocked']);
    screen.getByText('middle dirty');
    screen.getByText('oldest dirty');

    await go(router, to, opts);
    expect(asked()).toEqual(['middle']);
  });

  it('asks nothing when every guard is clean', async () => {
    const router = setup({ older: false, newer: false });
    await go(router, to, opts);
    expect(path(router)).toBe(target);
  });
});

describe('a parked navigation that changes under several guards', () => {
  const states = (router) => [...router.state.blockers.values()].map((blocker) => blocker.state);

  it('starts over when a different navigation begins', async () => {
    const router = setup({ older: true, newer: true });
    await go(router, '/other');
    await click('discard newer');
    expect(states(router)).toEqual(['blocked', 'proceeding']);
    await go(router, -1);
    // `newer` is clean now, so only `older` has anything to ask.
    expect(asked()).toEqual(['older']);
    expect(states(router)).toEqual(['blocked', 'unblocked']);
    await click('discard older');
    expect(path(router)).toBe('/before');
  });

  it('ignores a repeated or superseded proceed()', async () => {
    const router = setup({ older: true, newer: true });
    await go(router, '/other');
    const first = [...router.state.blockers.values()][1];
    await go(router, '/away');
    await act(async () => first.proceed());
    expect(asked()).toEqual(['newer']);
    const second = [...router.state.blockers.values()][1];
    await act(async () => { second.proceed(); second.proceed(); });
    expect(asked()).toEqual(['older']);
    expect(path(router)).toBe('/edit');
  });

  it('returns passed guards to idle when the parked one unmounts', async () => {
    const router = setup({ older: true, newer: true });
    await go(router, '/other');
    await click('discard newer');
    await click('close older');
    expect(states(router)).toEqual(['unblocked']);
    expect(path(router)).toBe('/edit');
  });

  it('continues past an already passed guard that unmounts', async () => {
    const router = setup({ older: true, newer: true });
    await go(router, -1);
    await click('discard newer');
    await click('close newer');
    await click('discard older');
    expect(path(router)).toBe('/before');
  });

  it('keeps history in order when the user goes Back again before a revert lands', async () => {
    const { router, traverse, flush } = setupDeferred(
      { older: true, newer: true },
      { initialEntries: ['/other', '/before', '/edit'] },
    );
    await traverse(-1);
    await traverse(-1);
    await flush();
    expect(path(router)).toBe('/edit');
    await click('discard newer');
    await flush();
    expect(asked()).toEqual(['older']);
    await click('discard older');
    await flush();
    expect(path(router)).toBe('/before');
    await traverse(-1);
    expect(path(router)).toBe('/other');
    await traverse(1);
    await traverse(1);
    expect(path(router)).toBe('/edit');
  });
});
