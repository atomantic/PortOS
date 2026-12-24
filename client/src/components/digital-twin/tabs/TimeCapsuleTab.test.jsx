import { afterEach, describe, it, expect, vi, beforeEach } from 'vitest';
import { cleanup, render as renderView, screen, waitFor, fireEvent } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Link, MemoryRouter, Route, Routes } from '../../../lib/router/index.js';

const render = (ui) => renderView(ui, { wrapper: MemoryRouter });

vi.mock('../../../services/apiDigitalTwin.js', async (importOriginal) => ({
  ...await importOriginal(),
  listTimeCapsuleSnapshots: vi.fn(),
  createTimeCapsuleSnapshot: vi.fn(),
  deleteTimeCapsuleSnapshot: vi.fn(),
  updateTimeCapsuleSnapshot: vi.fn(),
  compareTimeCapsuleSnapshots: vi.fn(async (...args) => (await importOriginal()).compareTimeCapsuleSnapshots(...args)),
}));

vi.mock('../../ui/Toast');
vi.mock('../../../lib/downloadBlob', () => ({ downloadBlob: vi.fn() }));

import toast from '../../ui/Toast';
import TimeCapsuleTab from './TimeCapsuleTab';
import { listTimeCapsuleSnapshots, createTimeCapsuleSnapshot, deleteTimeCapsuleSnapshot, updateTimeCapsuleSnapshot, compareTimeCapsuleSnapshots } from '../../../services/apiDigitalTwin.js';
import { downloadBlob } from '../../../lib/downloadBlob';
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

it('asks before a link drops the text of a new snapshot, and not after it is created', async () => {
  const user = userEvent.setup();
  listTimeCapsuleSnapshots.mockResolvedValue([]);
  createTimeCapsuleSnapshot.mockResolvedValue({ id: 's1', label: 'Example', createdAt: '2026-01-01T00:00:00.000Z', sizeBytes: 10, summary: {} });
  const open = async () => {
    renderView(
      <MemoryRouter initialEntries={['/digital-twin/time-capsule']}>
        <Link to="/other">Leave</Link>
        <Routes>
          <Route path="/digital-twin/time-capsule" element={<TimeCapsuleTab />} />
          <Route path="/other" element={<p>Other page</p>} />
        </Routes>
      </MemoryRouter>,
    );
    await user.click(await screen.findByRole('button', { name: /New Snapshot/ }));
    await user.type(screen.getByLabelText('Notes'), 'A long note');
  };
  await open();
  await user.click(screen.getByRole('link', { name: 'Leave' }));
  await user.click(await screen.findByRole('button', { name: 'Keep editing' }));
  expect(screen.getByLabelText('Notes')).toHaveValue('A long note');
  await user.type(screen.getByLabelText('Snapshot label'), 'Example');
  await user.click(screen.getByRole('button', { name: 'Create Snapshot' }));
  await waitFor(() => expect(screen.queryByLabelText('Notes')).toBeNull());
  await user.click(screen.getByRole('link', { name: 'Leave' }));
  expect(await screen.findByText('Other page')).toBeInTheDocument();
  cleanup();

  await open();
  await user.click(screen.getByRole('link', { name: 'Leave' }));
  await user.click(await screen.findByRole('button', { name: 'Discard' }));
  expect(await screen.findByText('Other page')).toBeInTheDocument();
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

describe('TimeCapsuleTab contents (#26662)', () => {
  const open = async (data) => {
    const snapshot = { id: '12345678-abcd', label: 'First', createdAt: '2026-01-01T00:00:00.000Z', sizeBytes: 10, summary: {}, data };
    listTimeCapsuleSnapshots.mockResolvedValue([snapshot]);
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(snapshot), { headers: { 'Content-Type': 'application/json' } })));
    const user = userEvent.setup();
    render(<TimeCapsuleTab />);
    await user.click(await screen.findByRole('button', { name: /^View details of/ }));
    await screen.findByText('Archived Files');
    return { user, snapshot };
  };
  afterEach(() => vi.unstubAllGlobals());

  it('opens documents, goals and stories by keyboard and downloads the capsule', async () => {
    const { user, snapshot } = await open({
      'meta.json': {},
      'goals.json': { goals: [{ id: 'g1', title: 'Learn to sail', status: 'active', description: 'Before the summer' }] },
      'autobiography/stories.json': { stories: [{ id: 's1', promptText: 'Your first home?', content: 'A small flat.' }] },
      documents: { 'VALUES.md': '# My values\n\nHonesty first.' },
    });
    await pressControl(user, screen.getByRole('button', { name: 'VALUES.md', expanded: false }));
    expect(screen.getByRole('heading', { name: 'My values' })).toBeInTheDocument();
    expect(screen.getByText('Honesty first.')).toBeInTheDocument();

    await pressControl(user, screen.getByRole('button', { name: 'Goals (1)' }));
    expect(screen.getByRole('listitem')).toHaveTextContent('Learn to sail · activeBefore the summer');
    await pressControl(user, screen.getByRole('button', { name: 'Life stories (1)' }));
    expect(screen.getByText('Your first home?')).toBeInTheDocument();
    expect(screen.getByText('A small flat.')).toBeInTheDocument();
    expect(screen.getByText('meta.json')).toBeInTheDocument();
    expect(screen.queryByText('goals.json')).toBeNull();

    await user.click(screen.getByRole('button', { name: 'Download capsule' }));
    const [text, filename] = downloadBlob.mock.calls[0];
    expect(JSON.parse(text)).toEqual(snapshot);
    expect(filename).toBe('time-capsule-2026-01-01-12345678.json');
  });

  it.each([
    ['no goals, stories or documents', { 'meta.json': {} }],
    ['nothing', {}],
  ])('opens an older capsule with %s', async (_name, data) => {
    await open(data);
    expect(screen.queryByRole('button', { name: /^(Goals|Life stories)/ })).toBeNull();
  });

  it('reads the stories of an older capsule that kept a bare list', async () => {
    const { user } = await open({ 'autobiography/stories.json': [{ id: 's1', content: 'An old story.' }] });
    await user.click(screen.getByRole('button', { name: 'Life stories (1)' }));
    expect(screen.getByText('An old story.')).toBeInTheDocument();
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

it('shows the whole notes of an opened snapshot', async () => {
  const row = { id: 's1', label: 'Example Snapshot', description: 'First line.\nSecond line.', createdAt: '2026-01-01T00:00:00.000Z', sizeBytes: 10 };
  listTimeCapsuleSnapshots.mockResolvedValue([row]);
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(row), { status: 200, headers: { 'content-type': 'application/json' } })));
  try {
    render(<TimeCapsuleTab />);
    await userEvent.setup().click(await screen.findByRole('button', { name: /^View details of/ }));
    const notes = await screen.findByRole('heading', { name: 'Notes' });
    expect(notes.nextElementSibling.textContent).toBe(row.description);
  } finally {
    vi.unstubAllGlobals();
  }
});

it('changes the label and notes of a snapshot, and gives the keyboard back', async () => {
  const user = userEvent.setup();
  const snapshot = { id: 's1', label: 'Sprng', description: 'Old notes', createdAt: '2026-01-01T00:00:00.000Z', sizeBytes: 10, summary: {} };
  listTimeCapsuleSnapshots.mockResolvedValue([snapshot]);
  updateTimeCapsuleSnapshot.mockImplementation(async (_id, details) => ({ ...snapshot, ...details }));
  renderView(
    <MemoryRouter initialEntries={['/digital-twin/time-capsule']}>
      <Link to="/other">Leave</Link>
      <Routes>
        <Route path="/digital-twin/time-capsule" element={<TimeCapsuleTab />} />
        <Route path="/other" element={<p>Other page</p>} />
      </Routes>
    </MemoryRouter>,
  );
  await pressControl(user, await screen.findByRole('button', { name: 'Edit label and notes of Sprng' }));
  const label = screen.getByLabelText('Snapshot label');
  expect(label).toHaveFocus();
  await user.clear(label);
  expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
  await user.type(label, 'Spring');
  await user.click(screen.getByRole('link', { name: 'Leave' }));
  await user.click(await screen.findByRole('button', { name: 'Keep editing' }));
  await pressControl(user, screen.getByRole('button', { name: 'Save' }));
  expect(updateTimeCapsuleSnapshot).toHaveBeenCalledExactlyOnceWith('s1', { label: 'Spring', description: 'Old notes' });
  await waitFor(() => expect(screen.getByRole('button', { name: 'Edit label and notes of Spring' })).toHaveFocus());
  expect(screen.getByText('Spring')).toBeInTheDocument();
});
