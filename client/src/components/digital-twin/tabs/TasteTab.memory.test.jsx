import { expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Link, MemoryRouter, Route, Routes } from '../../../lib/router/index.js';

vi.mock('../../../services/apiDigitalTwin.js', () => ({
  getTasteMemory: vi.fn(),
  getTasteNextQuestion: vi.fn(async () => ({ questionId: 'movies-core-1', text: 'Favorite film?' })),
  getTasteProfile: vi.fn(async () => ({ sections: [{ id: 'movies', label: 'Movies', description: 'Films', status: 'pending' }] })),
}));
vi.mock('../../../services/apiProviders.js', () => ({ getProviders: vi.fn(async () => ({ providers: [] })) }));
vi.mock('../../../services/socket', () => ({ default: { connected: false, on: vi.fn(), off: vi.fn(), emit: vi.fn() } }));
vi.mock('../../../hooks/useDefaultModel', async (original) => ({ ...await original(), default: () => ({ source: 'system' }) }));
vi.mock('../../ui/Toast');
vi.mock('../ObservedTasteEvidence', () => ({ default: () => null }));
vi.mock('./TasteChoices', () => ({ default: () => null }));
vi.mock('./TasteMemoryLearning', () => ({ default: () => null }));
vi.mock('../TwinProviderPicker.jsx', () => ({ default: () => null }));

import TasteTab from './TasteTab';
import { getTasteMemory } from '../../../services/apiDigitalTwin.js';

const entry = (id) => ({ id, kind: 'like', domain: 'image', text: `Entry ${id}`, evidence: [], confidence: 2, source: 'owner', pinned: false });

it('asks before typed text about a like is dropped by another entry, a section or another page', async () => {
  getTasteMemory.mockResolvedValue({ entries: [entry('a'), entry('b')], learning: false, settings: {}, lastRun: null });
  const user = userEvent.setup();
  render(
    <MemoryRouter initialEntries={['/digital-twin/taste']}>
      <Link to="/other">Leave</Link>
      <Routes>
        <Route path="/digital-twin/taste" element={<TasteTab />} />
        <Route path="/other" element={<p>Other page</p>} />
      </Routes>
    </MemoryRouter>,
  );
  const row = (id) => screen.getByRole('button', { name: new RegExp(`Entry ${id}`) });
  const text = () => screen.getByRole('textbox', { name: 'What you like or avoid' });
  await user.click(await screen.findByRole('button', { name: /Entry a/ }));
  await user.type(text(), ' at dusk');
  for (const control of [() => row('b'), () => row('a'), () => screen.getByRole('button', { name: 'Movies' }), () => screen.getByRole('link', { name: 'Leave' })]) {
    await user.click(control());
    await user.click(await screen.findByRole('button', { name: 'Keep editing' }));
    expect(text()).toHaveValue('Entry a at dusk');
  }

  await user.click(row('b'));
  await user.click(await screen.findByRole('button', { name: 'Discard' }));
  expect(text()).toHaveValue('Entry b');
  // Cancel is a choice, and nothing is typed in the other one.
  await user.type(text(), ' at dawn');
  await user.click(screen.getByRole('button', { name: 'Cancel' }));
  await user.click(screen.getByRole('button', { name: 'Movies' }));
  expect(await screen.findByText('Favorite film?')).toBeInTheDocument();
});
