import { afterEach, describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

vi.mock('../../../services/apiDigitalTwin.js', async (importOriginal) => ({
  ...await importOriginal(),
  listTimeCapsuleSnapshots: vi.fn(),
  createTimeCapsuleSnapshot: vi.fn(),
  deleteTimeCapsuleSnapshot: vi.fn(),
  compareTimeCapsuleSnapshots: vi.fn(async (...args) => (await importOriginal()).compareTimeCapsuleSnapshots(...args)),
}));

vi.mock('../../ui/Toast');

import toast from '../../ui/Toast';
import TimeCapsuleTab from './TimeCapsuleTab';
import { listTimeCapsuleSnapshots, createTimeCapsuleSnapshot, deleteTimeCapsuleSnapshot, compareTimeCapsuleSnapshots } from '../../../services/apiDigitalTwin.js';
import { pressControl } from '../../../test/pressControl.js';

beforeEach(() => vi.clearAllMocks());

describe('TimeCapsuleTab failed reads stay distinct from an empty archive (#12783)', () => {
  it('shows a retryable error, not "No snapshots yet", when the list read fails', async () => {
    const user = userEvent.setup();
    listTimeCapsuleSnapshots
      .mockRejectedValueOnce(new Error('archive offline'))
      .mockResolvedValueOnce([{ id: 's1', label: 'Example Snapshot', createdAt: '2026-01-01T00:00:00.000Z', sizeBytes: 10, counts: {} }]);
    render(<TimeCapsuleTab />);

    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load time capsule snapshots — archive offline');
    expect(screen.queryByText('No snapshots yet')).not.toBeInTheDocument();
    expect(screen.queryByText(/snapshots? archived/)).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('1 snapshot archived')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('shows the server error once when opening snapshot details fails', async () => {
    const user = userEvent.setup();
    listTimeCapsuleSnapshots.mockResolvedValue([{ id: 's1', label: 'Example Snapshot', createdAt: '2026-01-01T00:00:00.000Z', sizeBytes: 10, counts: {} }]);
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({ error: 'Snapshot file is unavailable' }), { status: 404 })));
    try {
      render(<TimeCapsuleTab />);
      await user.click(await screen.findByRole('button', { name: /^View details of/ }));
      await waitFor(() => expect(toast.error).toHaveBeenCalledExactlyOnceWith('Snapshot file is unavailable'));
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('keeps the empty copy for a genuinely empty archive', async () => {
    listTimeCapsuleSnapshots.mockResolvedValue([]);
    render(<TimeCapsuleTab />);

    expect(await screen.findByText('No snapshots yet')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('creates one snapshot when Enter is held or repeated during a create', async () => {
    const user = userEvent.setup();
    listTimeCapsuleSnapshots.mockResolvedValue([]);
    let finish;
    createTimeCapsuleSnapshot.mockReturnValue(new Promise(resolve => { finish = resolve; }));
    render(<TimeCapsuleTab />);
    await user.click(await screen.findByRole('button', { name: /New Snapshot/ }));
    const input = screen.getByPlaceholderText(/Snapshot label/);
    await user.type(input, 'Example');

    fireEvent.keyDown(input, { key: 'Enter' });
    fireEvent.keyDown(input, { key: 'Enter', repeat: true });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(createTimeCapsuleSnapshot).toHaveBeenCalledTimes(1);

    finish({ id: 's1', label: 'Example', createdAt: '2026-01-01T00:00:00.000Z', sizeBytes: 10, summary: {} });
    await waitFor(() => expect(toast.success).toHaveBeenCalledTimes(1));
  });
});

describe('TimeCapsuleTab personality traits (#26132)', () => {
  const at = '2026-01-01T00:00:00.000Z';
  const capsule = (id, label, traits = null) => ({ id, label, createdAt: at, sizeBytes: 10, summary: { documentCount: 1, traits } });
  const TRAITS = {
    bigFive: { O: 0.72, N: 0.3 },
    valuesHierarchy: [{ value: 'Family', priority: 2 }, { value: 'Honesty', priority: 1 }],
    communicationProfile: { formality: 3, verbosity: 5, preferredTone: 'warm' },
    lastAnalyzed: at,
    analysisVersion: '1.0',
  };
  const answer = (body) => vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(body), { headers: { 'Content-Type': 'application/json' } })));
  afterEach(() => vi.unstubAllGlobals());

  const view = async (snapshot) => {
    const user = userEvent.setup();
    listTimeCapsuleSnapshots.mockResolvedValue([snapshot]);
    answer(snapshot);
    render(<TimeCapsuleTab />);
    await user.click(await screen.findByRole('button', { name: /^View details of/ }));
    await screen.findByText('Metadata');
  };

  it('lists the traits of a snapshot by name', async () => {
    await view(capsule('s1', 'First', TRAITS));
    const list = screen.getByText('Personality Traits (at time of snapshot)').nextSibling;
    expect([...list.children].map(row => row.textContent)).toEqual([
      'Openness: 72/100', 'Neuroticism: 30/100', 'Formality: 3/10', 'Verbosity: 5/10', 'Preferred tone: warm', 'Values in order: Honesty, Family',
    ]);
  });

  it('shows no traits heading for a snapshot without them', async () => {
    await view(capsule('s1', 'First'));
    expect(screen.queryByText(/Personality Traits/)).toBeNull();
  });

  it('prints each change of a comparison as text', async () => {
    const user = userEvent.setup();
    listTimeCapsuleSnapshots.mockResolvedValue([capsule('s1', 'First'), capsule('s2', 'Second')]);
    answer({
      snapshot1: capsule('s1', 'First'), snapshot2: capsule('s2', 'Second'),
      changes: [{ field: 'Openness', before: '72/100', after: '60/100' }, { field: 'Preferred tone', before: null, after: 'warm' }, { field: 'Documents added', value: ['A.md', 'B.md'] }],
    });
    render(<TimeCapsuleTab />);
    await user.click(await screen.findByRole('button', { name: 'Compare' }));
    await user.click(screen.getByRole('checkbox', { name: 'Compare First' }));
    await user.click(screen.getByRole('checkbox', { name: 'Compare Second' }));
    await user.click(screen.getAllByRole('button', { name: 'Compare' }).at(-1));

    expect((await screen.findByText('Openness')).parentElement).toHaveTextContent('Openness72/100 → 60/100');
    expect(screen.getByRole('status')).toHaveTextContent('3 differences between the snapshots');
    expect(screen.getByText('Preferred tone').parentElement).toHaveTextContent('Preferred tonenot set → warm');
    expect(screen.getByText('Documents added').parentElement).toHaveTextContent('Documents addedA.md, B.md');
  });
});

describe('TimeCapsuleTab keyboard focus', () => {
  const capsule = (id, label) => ({ id, label, createdAt: '2026-01-01T00:00:00.000Z', sizeBytes: 10, summary: {} });
  const button = (name) => screen.getByRole('button', { name });

  it('goes back to New Snapshot after Cancel and after a create', async () => {
    listTimeCapsuleSnapshots.mockResolvedValue([capsule('s1', 'First')]);
    createTimeCapsuleSnapshot.mockReset().mockResolvedValue(capsule('s2', 'Second'));
    const user = userEvent.setup();
    render(<TimeCapsuleTab />);
    await pressControl(user, await screen.findByRole('button', { name: 'New Snapshot' }));
    expect(button('New Snapshot')).toHaveAttribute('aria-expanded', 'true');
    await pressControl(user, button('Cancel'));
    expect(button('New Snapshot')).toHaveFocus();
    expect(button('New Snapshot')).toHaveAttribute('aria-expanded', 'false');
    await user.keyboard('{Enter}');
    await user.keyboard('Second');
    await pressControl(user, button('Create Snapshot'));
    expect(await screen.findByText('Second')).toBeInTheDocument();
    expect(button('New Snapshot')).toHaveFocus();
  });

  it('goes to the list after a delete, and to the two Compare buttons', async () => {
    listTimeCapsuleSnapshots.mockResolvedValue([capsule('s1', 'First'), capsule('s2', 'Second'), capsule('s3', 'Third')]);
    deleteTimeCapsuleSnapshot.mockResolvedValue({});
    compareTimeCapsuleSnapshots.mockResolvedValue({ snapshot1: capsule('s2', 'Second'), snapshot2: capsule('s3', 'Third'), changes: [] });
    const user = userEvent.setup();
    render(<TimeCapsuleTab />);
    await pressControl(user, (await screen.findAllByRole('button', { name: /Delete snapshot/ }))[0]);
    await pressControl(user, button('Delete'));
    expect(screen.queryByText('First')).toBeNull();
    expect(screen.getByRole('group', { name: 'Snapshots' })).toHaveFocus();

    await pressControl(user, button('Compare'));
    expect(screen.getAllByRole('button', { name: 'Compare' })[0]).toHaveAttribute('aria-pressed', 'true');
    await pressControl(user, screen.getByRole('checkbox', { name: 'Compare Second' }), ' ');
    await pressControl(user, screen.getByRole('checkbox', { name: 'Compare Third' }), ' ');
    await pressControl(user, screen.getAllByRole('button', { name: 'Compare' })[1]);
    await pressControl(user, await screen.findByRole('button', { name: 'Close' }));
    expect(screen.getAllByRole('button', { name: 'Compare' })[1]).toHaveFocus();
    await pressControl(user, button('Cancel'));
    expect(button('Compare')).toHaveFocus();
    expect(button('Compare')).toHaveAttribute('aria-pressed', 'false');
  });
});
