import { useState } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { Link, MemoryRouter, Route, Routes, useNavigate } from '../../../lib/router/index.js';

const api = vi.hoisted(() => ({ previewSourceWatch: vi.fn(), saveSourceWatch: vi.fn(), removeSourceWatch: vi.fn() }));
vi.mock('../../../services/apiBrain.js', () => api);

import SourceWatchDrawer from './SourceWatchDrawer.jsx';

const source = { id: 'feed-1', title: 'Example Feed', url: 'https://example.com/feed' };
const watch = {
  sourceType: 'feed', sourceId: 'feed-1',
  settings: { enabled: true, paused: false, mode: 'feed_items', intervalMinutes: 60, includeKeywords: [], excludeKeywords: [], notifyOnBaseline: false },
};
const QUESTION = 'Discard your unsaved changes to this watch?';

// The drawer is opened from page state, as in the Feeds and Links tabs.
function Harness() {
  const [open, setOpen] = useState(true);
  const [watches, setWatches] = useState({ 'feed-1': watch });
  const navigate = useNavigate();
  const resource = { watches, loaded: true, apply: (id, next) => setWatches((prev) => ({ ...prev, [id]: next })) };
  return (
    <>
      <Link to="/elsewhere">Sidebar link</Link>
      <button type="button" onClick={() => navigate(-1)}>Back</button>
      {open && <SourceWatchDrawer source={source} type="feed" resource={resource} onClose={() => setOpen(false)} />}
    </>
  );
}

const open = () => render(
  <MemoryRouter initialEntries={['/previous', '/feeds']} initialIndex={1}>
    <Routes>
      <Route path="/feeds" element={<Harness />} />
      <Route path="/previous" element={<p>Another page</p>} />
      <Route path="/elsewhere" element={<p>Another page</p>} />
    </Routes>
  </MemoryRouter>,
);
const keywords = () => screen.getByLabelText('Include keywords');
const type = (value) => fireEvent.change(keywords(), { target: { value } });
// The drawer makes the rest of the page inert, hence `hidden`.
const click = (name, role = 'button') => act(async () => { fireEvent.click(screen.getByRole(role, { name, hidden: true })); });
const pressEscape = () => act(async () => { fireEvent.keyDown(window, { key: 'Escape' }); });
const clickOutside = () => act(async () => { fireEvent.click(document.querySelector('[aria-hidden="true"].absolute.inset-0')); });
const CLOSE = 'Close Watch for changes';

describe('SourceWatchDrawer unsaved edits', () => {
  beforeEach(() => vi.clearAllMocks());

  it.each([['Escape', pressEscape], ['a click outside', clickOutside]])('ignores %s while dirty', async (_name, dismiss) => {
    open();
    type('release');
    await dismiss();
    expect(keywords()).toHaveValue('release');
    expect(screen.queryByText(QUESTION)).toBeNull();
  });

  it.each([['Escape', pressEscape], ['a click outside', clickOutside]])('closes a clean drawer on %s', async (_name, dismiss) => {
    open();
    await dismiss();
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('counts a retyped interval as unchanged', async () => {
    open();
    const interval = screen.getByLabelText('Minutes between checks');
    fireEvent.change(interval, { target: { value: '90' } });
    fireEvent.change(interval, { target: { value: '60' } });
    await click(CLOSE);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it.each([[CLOSE, 'button'], ['Back', 'button'], ['Sidebar link', 'link']])(
    'asks once on %s, keeps the text, and leaves on Discard',
    async (name, role) => {
      open();
      type('release');
      await click(name, role);
      expect(screen.getAllByText(QUESTION)).toHaveLength(1);
      await click('Keep editing');
      expect(screen.queryByText(QUESTION)).toBeNull();
      expect(keywords()).toHaveValue('release');

      await click(name, role);
      await click('Discard');
      expect(screen.queryByText(QUESTION)).toBeNull();
      expect(screen.queryByRole('dialog')).toBeNull();
      if (name !== CLOSE) expect(screen.getByText('Another page')).toBeInTheDocument();
    },
  );

  it('asks a single question when a navigation follows Close', async () => {
    open();
    type('release');
    await click(CLOSE);
    await click('Sidebar link', 'link');
    expect(screen.getAllByText(QUESTION)).toHaveLength(1);
    await click('Discard');
    expect(screen.getByText('Another page')).toBeInTheDocument();
  });

  it('closes without asking after a save', async () => {
    api.saveSourceWatch.mockResolvedValue({ ...watch, settings: { ...watch.settings, includeKeywords: ['release'] } });
    open();
    type('release\n');
    await click('Save watch');
    await click(CLOSE);
    expect(screen.queryByText(QUESTION)).toBeNull();
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('removes a watch with unsaved edits without asking', async () => {
    let finish;
    api.removeSourceWatch.mockReturnValue(new Promise((resolve) => { finish = resolve; }));
    open();
    type('release');
    await click('Remove watch');
    await act(async () => { fireEvent.click(screen.getAllByRole('button', { name: 'Remove watch' }).at(-1)); });
    await click('Sidebar link', 'link');
    expect(screen.queryByText(QUESTION)).toBeNull();
    expect(screen.getByText('Another page')).toBeInTheDocument();
    await act(async () => { finish(); });
  });
});
