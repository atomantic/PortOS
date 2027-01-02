/**
 * Creative Commission detail page — render-history project resolution (#4148).
 *
 * The page used to pull EVERY Creative Director project just to index the ones
 * its runs reference, so its cost scaled with the install's total project count.
 * These cases pin the batch-by-id fetch: only the referenced ids go out, the
 * whole-list route is never touched, and an id the batch can't resolve still
 * degrades to the status-only card.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, act, fireEvent, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes, Link } from '../lib/router/index.js';
import { SatPhoneFaceplate } from '../components/voice/SatPhoneFaceplate.jsx';
import { useImperativeHandle } from 'react';
import { __resetInstanceFeatureCache } from '../hooks/useInstanceFeatures.js';
import { __resetRenderPracticeOfferCache } from '../components/meatspace/post/RenderPracticeOffer.jsx';

const postMock = vi.hoisted(() => ({
  getInstanceFeatures: vi.fn(() => Promise.resolve({ features: [] })),
  getPostStats: vi.fn(() => Promise.resolve({ completedToday: true })),
  reportPostFunnelStep: vi.fn(),
}));
vi.mock('../services/apiAppShell.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getInstanceFeatures: (...args) => postMock.getInstanceFeatures(...args),
}));
vi.mock('../services/apiMeatspace.js', () => ({
  getPostStats: (...args) => postMock.getPostStats(...args),
}));
vi.mock('../services/apiPostFunnel.js', () => ({
  reportPostFunnelStep: (...args) => postMock.reportPostFunnelStep(...args),
}));

const socketHandlers = vi.hoisted(() => new Map());
vi.mock('../services/socket', () => ({
  default: {
    on: (event, fn) => { if (!socketHandlers.has(event)) socketHandlers.set(event, new Set()); socketHandlers.get(event).add(fn); },
    off: (event, fn) => socketHandlers.get(event)?.delete(fn),
    emit: vi.fn(),
  },
}));
const fireSocket = async (event, payload) => act(async () => {
  for (const fn of socketHandlers.get(event) || []) fn(payload);
});

vi.mock('../services/apiCreativeCommission.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getCommission: vi.fn(),
  updateCommission: vi.fn(),
  deleteCommission: vi.fn(),
  removeCommissionRun: vi.fn(),
  submitCommissionFeedback: vi.fn(),
  runCommissionNow: vi.fn(),
}));
vi.mock('../services/apiCreativeDirector.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getCreativeDirectorProjectsByIds: vi.fn(() => Promise.resolve([])),
  listCreativeDirectorProjects: vi.fn(() => Promise.resolve([])),
}));
// The config form loads model catalogs on mount — out of scope here, and it
// would put real requests behind the assertions about which projects load.
// It exposes one edit button and a save button so the dirty/saving gating on
// Run now can be driven without the real form's catalog fetches.
vi.mock('../components/creative-commission/CommissionConfigForm.jsx', () => ({
  default: ({ form, patchForm, onSave, showEnabled, saveRef }) => {
    useImperativeHandle(saveRef, () => ({ save: onSave }));
    return <div>
      <output aria-label="form-intent">{form.brief.intent}</output>
      {showEnabled && <span>Enabled box</span>}
      <button type="button" onClick={() => patchForm(['name'], 'Edited name')}>edit-name</button>
      <button type="button" onClick={() => patchForm(['sketchSet', 'notes'], 'First note\nSecond note\nA new note')}>add-note</button>
      <button type="button" onClick={onSave}>save-config</button>
    </div>;
  },
}));
// Callable: the degraded run-history warning (#7529) is a render-prop toast,
// so the double has to be a function with the named helpers hung off it.
vi.mock('../services/apiCreativeSketches.js', () => ({ listSketches: vi.fn(() => Promise.resolve([])), rateSketch: vi.fn() }));
vi.mock('../components/ui/Toast');
// ProjectPreview reaches into the media/job graph; the assertions here are about
// which projects resolved (and, for #4149, which snapshot of a project is on
// screen), so stub it down to an identifiable marker carrying the status.
vi.mock('../components/creative-director/ProjectPreview.jsx', () => ({
  default: ({ project }) => <div data-testid={`preview-${project.id}`}>{project.status}</div>,
}));

import {
  getCommission,
  runCommissionNow,
  updateCommission,
  deleteCommission,
  removeCommissionRun,
} from '../services/apiCreativeCommission.js';
import { getCreativeDirectorProjectsByIds, listCreativeDirectorProjects } from '../services/apiCreativeDirector.js';
import { listSketches } from '../services/apiCreativeSketches.js';
import toast from '../components/ui/Toast';
import CreativeCommissionDetail from './CreativeCommissionDetail';
import { getRecordTitles } from '../lib/recordTitles.js';

const COMMISSION = {
  id: 'cc-1',
  name: 'Example commission',
  enabled: true,
  targetAbility: 'video',
  schedule: { kind: 'cron', cron: '0 9 * * *' },
  assignment: {},
  feedback: [],
  runs: [
    { id: 'run-1', projectId: 'cd-1', status: 'started', ranAt: '2026-05-01T10:00:00.000Z' },
    { id: 'run-2', projectId: 'cd-2', status: 'started', ranAt: '2026-05-02T10:00:00.000Z' },
    // Same project as run-1 — the batch must de-duplicate it.
    { id: 'run-3', projectId: 'cd-1', status: 'started', ranAt: '2026-05-03T10:00:00.000Z' },
    // No render at all — contributes no id.
    { id: 'run-4', projectId: null, status: 'skipped', ranAt: '2026-05-04T10:00:00.000Z' },
  ],
};

const renderPage = async () => {
  // The heading can render before the effect that initializes the form and its saved snapshot.
  await act(async () => { render(<MemoryRouter><CreativeCommissionDetail /></MemoryRouter>); });
  await screen.findByRole('heading', { name: COMMISSION.name });
};

describe('CreativeCommissionDetail render-history project resolution (#4148)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getCommission.mockResolvedValue(COMMISSION);
    getCreativeDirectorProjectsByIds.mockResolvedValue([]);
  });

  it('puts the commission name in Recent once it loads', async () => {
    localStorage.clear();
    await act(async () => {
      render(
        <MemoryRouter initialEntries={['/creative-commission/cc-1']}>
          <Routes><Route path="/creative-commission/:id" element={<CreativeCommissionDetail />} /></Routes>
        </MemoryRouter>,
      );
    });
    await screen.findByRole('heading', { name: COMMISSION.name });
    await waitFor(() => expect(getRecordTitles()['/creative-commission/cc-1']).toBe(COMMISSION.name));
  });

  it('removes a skipped history entry only after confirmation, without removing renders', async () => {
    removeCommissionRun.mockResolvedValueOnce({ id: 'run-4', deleted: true });
    getCreativeDirectorProjectsByIds.mockResolvedValue([{ id: 'cd-1', status: 'complete' }]);
    await act(async () => {
      render(
        <MemoryRouter initialEntries={['/creative-commission/cc-1']}>
          <Routes><Route path="/creative-commission/:id" element={<CreativeCommissionDetail />} /></Routes>
        </MemoryRouter>,
      );
    });
    fireEvent.click(screen.getByRole('button', { name: 'Remove run' }));
    expect(removeCommissionRun).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(removeCommissionRun).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Remove run' }));
    fireEvent.click(screen.getByRole('button', { name: 'Remove', exact: true }));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Remove run' })).not.toBeInTheDocument());
    expect(removeCommissionRun).toHaveBeenCalledWith('cc-1', 'run-4', { silent: true });
    await waitFor(() => expect(screen.getAllByTestId('preview-cd-1')).toHaveLength(2));
    expect(deleteCommission).not.toHaveBeenCalled();
  });

  it('fetches only the projects its runs reference, never the whole list', async () => {
    getCreativeDirectorProjectsByIds.mockResolvedValue([
      { id: 'cd-1', name: 'P1' }, { id: 'cd-2', name: 'P2' },
    ]);
    await renderPage();

    await waitFor(() => expect(getCreativeDirectorProjectsByIds).toHaveBeenCalled());
    const [ids] = getCreativeDirectorProjectsByIds.mock.calls[0];
    expect([...ids].sort()).toEqual(['cd-1', 'cd-2']);
    expect(listCreativeDirectorProjects).not.toHaveBeenCalled();

    await waitFor(() => expect(screen.getAllByTestId('preview-cd-1')).toHaveLength(2));
    expect(screen.getAllByTestId('preview-cd-2')).toHaveLength(1);
  });

  it('skips the request entirely when no run references a project', async () => {
    getCommission.mockResolvedValue({
      ...COMMISSION,
      runs: [{ id: 'run-9', projectId: null, status: 'skipped', ranAt: '2026-05-04T10:00:00.000Z' }],
    });
    await renderPage();

    await screen.findByText('no render');
    expect(getCreativeDirectorProjectsByIds).not.toHaveBeenCalled();
    expect(listCreativeDirectorProjects).not.toHaveBeenCalled();
  });

  it('degrades a run whose project the batch could not resolve to a status-only card', async () => {
    getCreativeDirectorProjectsByIds.mockResolvedValue([{ id: 'cd-1', name: 'P1' }]);
    await renderPage();

    await waitFor(() => expect(screen.getAllByTestId('preview-cd-1')).toHaveLength(2));
    // cd-2 was requested but is gone (pruned project) — no preview, and the
    // run is grouped under the "no longer available" summary rather than staying in a loading state.
    expect(screen.queryByTestId('preview-cd-2')).toBeNull();
    expect(screen.getByText('1 older render is no longer available')).toBeTruthy();
  });
});

/**
 * Live render refresh (#4149).
 *
 * A commission fire creates the CD project and returns; the render lands minutes
 * later. The page used to sit on the stale "no render yet" card until a reload,
 * and the Run-now toast said as much. Project invalidations now refresh the
 * referenced batch while idle detail pages issue no recurring traffic.
 */
describe('CreativeCommissionDetail live render refresh (#4149)', () => {
  // Drain pending promises (and advance beyond the former polling interval) inside act.
  const settle = async (ms = 0) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };
  const mountLoaded = async () => {
    render(<MemoryRouter><CreativeCommissionDetail /></MemoryRouter>);
    // Commission fetch → id-set effect → project batch fetch: two awaits deep.
    await settle();
    await settle();
  };
  const withRun = (ranAt) => ({
    ...COMMISSION,
    runs: [{ id: 'run-1', projectId: 'cd-1', status: 'started', trigger: 'manual', ranAt }],
  });

  beforeEach(() => {
    vi.clearAllMocks();
    getCommission.mockResolvedValue(COMMISSION);
    getCreativeDirectorProjectsByIds.mockResolvedValue([]);
  });
  afterEach(() => { vi.useRealTimers(); });

  it('swaps a still-generating run to its finished render without a reload', async () => {
    vi.useFakeTimers();
    getCommission.mockResolvedValue(withRun(new Date().toISOString()));
    getCreativeDirectorProjectsByIds
      .mockResolvedValueOnce([{ id: 'cd-1', status: 'rendering' }])
      .mockResolvedValue([{ id: 'cd-1', status: 'complete', finalVideoId: 'job-1' }]);

    await mountLoaded();
    expect(screen.getByTestId('preview-cd-1').textContent).toBe('rendering');
    const beforePoll = getCreativeDirectorProjectsByIds.mock.calls.length;

    await settle(30000);
    expect(getCreativeDirectorProjectsByIds).toHaveBeenCalledTimes(beforePoll);
    await fireSocket('creative-director:project:changed', { id: 'unrelated' });
    expect(getCreativeDirectorProjectsByIds).toHaveBeenCalledTimes(beforePoll);
    const commissionCalls = getCommission.mock.calls.length;
    await fireSocket('creative-director:project:changed', { id: 'cd-1' });
    expect(getCreativeDirectorProjectsByIds).toHaveBeenCalledTimes(beforePoll + 1);
    expect(getCommission).toHaveBeenCalledTimes(commissionCalls);
    expect(screen.getByTestId('preview-cd-1').textContent).toBe('complete');
  });

  it('reconciles a terminal project once per tab re-show', async () => {
    vi.useFakeTimers();
    getCommission.mockResolvedValue(withRun(new Date().toISOString()));
    getCreativeDirectorProjectsByIds.mockResolvedValue([
      { id: 'cd-1', status: 'complete', finalVideoId: 'job-1' },
    ]);

    await mountLoaded();
    const settledCalls = getCreativeDirectorProjectsByIds.mock.calls.length;

    await settle(30000);
    expect(getCreativeDirectorProjectsByIds.mock.calls.length).toBe(settledCalls);
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
    fireEvent(document, new Event('visibilitychange'));
    await fireSocket('creative-director:project:changed', { id: 'cd-1' });
    expect(getCreativeDirectorProjectsByIds).toHaveBeenCalledTimes(settledCalls);
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
    await act(async () => { fireEvent(document, new Event('visibilitychange')); });
    expect(getCreativeDirectorProjectsByIds).toHaveBeenCalledTimes(settledCalls + 1);
    await act(async () => { fireEvent(document, new Event('visibilitychange')); });
    expect(getCreativeDirectorProjectsByIds).toHaveBeenCalledTimes(settledCalls + 1);
  });

  it('does not poll even when a project remains rendering', async () => {
    vi.useFakeTimers();
    // A run whose project stalled mid-render hours ago: polling it forever would
    // burn a request every 5s on any tab left open, and no poll can rescue it.
    const stale = new Date(Date.now() - 7 * 60 * 60 * 1000).toISOString();
    getCommission.mockResolvedValue(withRun(stale));
    getCreativeDirectorProjectsByIds.mockResolvedValue([{ id: 'cd-1', status: 'rendering' }]);

    await mountLoaded();
    const initialCalls = getCreativeDirectorProjectsByIds.mock.calls.length;

    await settle(30000);
    expect(getCreativeDirectorProjectsByIds.mock.calls.length).toBe(initialCalls);
  });

  it('treats a project the batch resolved as pruned as settled, not in flight', async () => {
    vi.useFakeTimers();
    // The batch answered for this exact id set and omitted cd-1 — the project is
    // gone. Polling can never resurrect it, so the page must not keep asking.
    getCommission.mockResolvedValue(withRun(new Date().toISOString()));
    getCreativeDirectorProjectsByIds.mockResolvedValue([]);

    await mountLoaded();
    expect(screen.getByText('1 older render is no longer available')).toBeTruthy();
    const prunedCalls = getCreativeDirectorProjectsByIds.mock.calls.length;

    await settle(30000);
    expect(getCreativeDirectorProjectsByIds.mock.calls.length).toBe(prunedCalls);
  });

  it('retries a failed project batch on reconnect without recurring reads', async () => {
    vi.useFakeTimers();
    // A FAILED fetch is not an authoritative "pruned" answer — an unresolved id
    // still means "not known yet"; reconnect must retry the read.
    getCommission.mockResolvedValue(withRun(new Date().toISOString()));
    getCreativeDirectorProjectsByIds.mockRejectedValue(new Error('offline'));

    await mountLoaded();
    const failedCalls = getCreativeDirectorProjectsByIds.mock.calls.length;

    await settle(30000);
    expect(getCreativeDirectorProjectsByIds).toHaveBeenCalledTimes(failedCalls);
    await fireSocket('connect');
    expect(getCreativeDirectorProjectsByIds).toHaveBeenCalledTimes(failedCalls + 1);
  });

  it('refetches the render batch for a new run and drops the reload advice', async () => {
    const started = {
      id: 'run-new', projectId: 'cd-new', status: 'started', trigger: 'manual',
      ranAt: new Date().toISOString(),
    };
    getCommission.mockResolvedValue({ ...COMMISSION, runs: [] });
    runCommissionNow.mockResolvedValue({
      status: 'started', commission: { ...COMMISSION, runs: [started] },
    });
    render(<MemoryRouter><CreativeCommissionDetail /></MemoryRouter>);
    await screen.findByRole('heading', { name: COMMISSION.name });

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /Run commission .* now/i }));
    });

    await waitFor(() => expect(getCreativeDirectorProjectsByIds)
      .toHaveBeenCalledWith(['cd-new'], { silent: true }));
    expect(toast.success).toHaveBeenCalledWith(expect.stringContaining('appears below'));
    expect(toast.success).toHaveBeenCalledWith(expect.not.stringContaining('reload'));
  });

  // #7529: the started fire whose run-history write was lost. The project is
  // real and running, but nothing was persisted, so the gallery this page
  // derives from persisted run ids stays empty — promising a render 'appears
  // below' is the one thing the page must not do here.
  it('does not promise a gallery render when the run-history write was lost', async () => {
    getCommission.mockResolvedValue({ ...COMMISSION, runs: [] });
    runCommissionNow.mockResolvedValue({
      status: 'started',
      projectId: 'cd-orphan',
      run: null,
      historyWarning: {
        code: 'run-history-unavailable', outcome: 'started', trigger: 'manual',
        commissionId: 'cc-1', projectId: 'cd-orphan', detail: 'write-failed:ETIMEDOUT',
      },
      commission: { ...COMMISSION, runs: [] },
    });
    render(<MemoryRouter><CreativeCommissionDetail /></MemoryRouter>);
    await screen.findByRole('heading', { name: COMMISSION.name });

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /Run commission .* now/i }));
    });

    // Only the WIRING is under test here — that the page hands the server's
    // response to toastRunOutcome instead of branching on status itself.
    // runOutcomeToast.test.jsx owns what the warning toast renders.
    await waitFor(() => expect(toast).toHaveBeenCalled());
    expect(toast.success).not.toHaveBeenCalledWith(expect.stringContaining('appears below'));
  });
});

describe('CreativeCommissionDetail stop controls', () => {
  // These assert the id the page sends, so mount it behind its real route rather
  // than the bare-element helper above (which leaves useParams() empty).
  const renderRouted = async () => {
    render(
      <MemoryRouter initialEntries={['/creative-commission/cc-1']}>
        <Routes>
          <Route path="/creative-commission" element={<h1>Creative commissions</h1>} />
          <Route path="/creative-commission/:id" element={<CreativeCommissionDetail />} />
        </Routes>
      </MemoryRouter>,
    );
    await screen.findByRole('heading', { name: COMMISSION.name });
  };

  beforeEach(() => {
    vi.clearAllMocks();
    getCommission.mockResolvedValue(COMMISSION);
    getCreativeDirectorProjectsByIds.mockResolvedValue([]);
    updateCommission.mockResolvedValue({ ...COMMISSION, enabled: false });
    deleteCommission.mockResolvedValue({ ok: true });
  });

  it('tells the user that pausing also stops generation already in flight', async () => {
    await renderRouted();

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /Pause commission/i }));
    });

    expect(updateCommission).toHaveBeenCalledWith('cc-1', { enabled: false }, { silent: true });
    expect(toast.success).toHaveBeenCalledWith(expect.stringContaining('still making is stopped'));
  });

  it('warns at the top that the next run will be skipped, until the commission is paused', async () => {
    getCommission.mockResolvedValue({ ...COMMISSION, nextRunProblem: 'The plan provider is turned off.' });
    await renderRouted();

    expect(screen.getByText(/The next run will be skipped:/)).toHaveTextContent('The plan provider is turned off.');
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /Pause commission/i }));
    });
    expect(screen.queryByText(/The next run will be skipped:/)).not.toBeInTheDocument();
  });

  it('says which renders of a sketch set pausing cancels', async () => {
    getCommission.mockResolvedValue({ ...COMMISSION, targetAbility: 'image', sketchSet: { counts: { image: 2, clip: 0, synth: 0, text: 0 }, notes: [] } });
    await renderRouted();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /Pause commission/i })); });
    expect(toast.success).toHaveBeenCalledWith('Commission paused. Renders that had not started are canceled.');
  });

  it('says nothing about in-flight work when RESUMING the schedule', async () => {
    getCommission.mockResolvedValue({ ...COMMISSION, enabled: false });
    await renderRouted();

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /Resume commission/i }));
    });

    expect(toast.success).toHaveBeenCalledWith('Schedule resumed');
  });

  it('reports the stop when the commission is deleted', async () => {
    await renderRouted();

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /^Delete commission/i }));
    });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    });

    expect(deleteCommission).toHaveBeenCalledWith('cc-1', { silent: true });
    expect(await screen.findByRole('heading', { name: 'Creative commissions' })).toBeInTheDocument();
    expect(toast.success).toHaveBeenCalledWith(expect.stringContaining('still making is stopped'));
  });
});

it('reconciles commission events and rejects project batches from a prior route', async () => {
  let resolveOld;
  const other = { ...COMMISSION, id: 'cc-other', name: 'Other commission', runs: [{ id: 'other-run', projectId: 'cd-other', status: 'started' }] };
  getCommission.mockImplementation(id => Promise.resolve(id === 'cc-other' ? other : COMMISSION));
  getCreativeDirectorProjectsByIds.mockImplementation(ids => ids.includes('cd-other')
    ? Promise.resolve([{ id: 'cd-other', status: 'complete' }])
    : new Promise(resolve => { resolveOld = resolve; }));
  render(<MemoryRouter initialEntries={['/creative-commission/cc-1']}>
    <Link to="/creative-commission/cc-other">Other</Link>
    <Routes><Route path="/creative-commission/:id" element={<CreativeCommissionDetail />} /></Routes>
  </MemoryRouter>);
  await screen.findByRole('heading', { name: COMMISSION.name });
  await waitFor(() => expect(resolveOld).toBeTypeOf('function'));
  await act(async () => screen.getByRole('link', { name: 'Other' }).click());
  await screen.findByTestId('preview-cd-other');
  await act(async () => resolveOld([{ id: 'cd-1', status: 'rendering' }]));
  expect(screen.queryByTestId('preview-cd-1')).not.toBeInTheDocument();
  expect(screen.getByTestId('preview-cd-other')).toHaveTextContent('complete');
  const calls = getCommission.mock.calls.length;
  await fireSocket('commission:changed', { id: 'cc-1' });
  expect(getCommission).toHaveBeenCalledTimes(calls);
  getCommission.mockResolvedValue({ ...other, name: 'Renamed commission' });
  await fireSocket('commission:changed', { id: 'cc-other' });
  expect(screen.getByRole('heading', { name: 'Renamed commission' })).toBeInTheDocument();
});

describe('CreativeCommissionDetail Run now gating', () => {
  const runButton = () => screen.getByRole('button', { name: /Run commission .* now/i });

  beforeEach(() => {
    vi.clearAllMocks();
    // A savable record: the save path validates the brief before sending.
    getCommission.mockResolvedValue({ ...COMMISSION, brief: { intent: 'An example brief' } });
    getCreativeDirectorProjectsByIds.mockResolvedValue([]);
  });

  it('blocks Run now on unsaved edits and while saving, and re-enables after the save lands', async () => {
    let finishSave;
    updateCommission.mockReturnValue(new Promise((resolve) => { finishSave = resolve; }));
    await renderPage();
    expect(runButton().disabled).toBe(false);

    fireEvent.click(screen.getByText('edit-name'));
    expect(runButton().disabled).toBe(true);
    expect(screen.getByText('Save configuration changes before running')).toBeTruthy();

    fireEvent.click(screen.getByText('save-config'));
    await screen.findByText('Saving changes…');
    expect(runButton().disabled).toBe(true);

    await act(async () => { finishSave({ ...COMMISSION, name: 'Edited name' }); });
    await waitFor(() => expect(runButton().disabled).toBe(false));
    expect(screen.queryByText('Save configuration changes before running')).toBeNull();
    expect(runCommissionNow).not.toHaveBeenCalled();
  });

  it.each([
    ['another field', 'edit-name', ['Second note']],
    ['the notes', 'add-note', ['Second note', 'A new note']],
  ])('does not send back a note that a run used while the user was changing %s', async (_name, edit, notes) => {
    const set = (left) => ({ ...COMMISSION, brief: {}, schedule: { kind: 'DAILY', atLocalTime: '06:30' }, runs: [], sketchSet: { counts: { text: 1 }, notes: left } });
    getCommission.mockResolvedValue(set(['First note', 'Second note']));
    await renderPage();
    fireEvent.click(screen.getByRole('button', { name: edit }));
    getCommission.mockResolvedValue(set(['Second note']));
    await fireSocket('commission:changed', {});
    await waitFor(() => expect(getCommission).toHaveBeenCalledTimes(2));
    await act(async () => {});
    fireEvent.click(screen.getByRole('button', { name: 'save-config' }));
    await waitFor(() => expect(updateCommission).toHaveBeenCalled());
    expect(updateCommission.mock.calls[0][1].sketchSet.notes).toEqual(notes);
  });

  it('does not send back a note that Run now used while the page was still reading the change', async () => {
    const set = (notes) => ({ ...COMMISSION, brief: {}, schedule: { kind: 'DAILY', atLocalTime: '06:30' }, runs: [], sketchSet: { counts: { text: 1 }, notes } });
    getCommission.mockResolvedValue(set(['First note', 'Second note']));
    updateCommission.mockResolvedValue({});
    let finishRun;
    runCommissionNow.mockReturnValue(new Promise((resolve) => { finishRun = resolve; }));
    await renderPage();
    fireEvent.click(runButton());
    // The run's own event starts a read, and the answer to Run now arrives before it.
    let finishRead;
    getCommission.mockReturnValueOnce(new Promise((resolve) => { finishRead = resolve; }));
    getCommission.mockResolvedValue(set(['Second note']));
    await fireSocket('commission:changed', {});
    await act(async () => finishRun({ status: 'completed', sketchIds: ['s-1'], commission: set(['Second note']) }));
    await act(async () => finishRead(set(['Second note'])));
    fireEvent.click(screen.getByText('edit-name'));
    fireEvent.click(screen.getByText('save-config'));
    await waitFor(() => expect(updateCommission).toHaveBeenCalled());
    expect(updateCommission.mock.calls[0][1].sketchSet.notes).toEqual(['Second note']);
  });

  it('leaves a commission paused elsewhere paused when another field is saved', async () => {
    updateCommission.mockResolvedValue({ ...COMMISSION, enabled: false, name: 'Edited name' });
    await renderPage();
    getCommission.mockResolvedValue({ ...COMMISSION, brief: { intent: 'An example brief' }, enabled: false });
    await fireSocket('commission:changed', {});
    await screen.findByText('Paused');
    fireEvent.click(screen.getByText('edit-name'));
    fireEvent.click(screen.getByText('save-config'));
    await waitFor(() => expect(updateCommission).toHaveBeenCalled());
    expect(updateCommission.mock.calls[0][1]).toMatchObject({ name: 'Edited name' });
    expect(updateCommission.mock.calls[0][1]).not.toHaveProperty('enabled');
    expect(screen.queryByText('Enabled box')).toBeNull();
  });

  it('shows a brief changed elsewhere, but keeps unsaved edits', async () => {
    updateCommission.mockResolvedValue({});
    const changeBrief = async (intent) => {
      getCommission.mockResolvedValue({ ...COMMISSION, brief: { intent } });
      await fireSocket('commission:changed', {});
    };
    await renderPage();
    await changeBrief('A second brief');
    await waitFor(() => expect(screen.getByLabelText('form-intent')).toHaveTextContent('A second brief'));
    expect(runButton().disabled).toBe(false);

    fireEvent.click(screen.getByText('edit-name'));
    await changeBrief('A third brief');
    await waitFor(() => expect(getCommission).toHaveBeenCalledTimes(3));
    await act(async () => {});
    expect(screen.getByLabelText('form-intent')).toHaveTextContent('A second brief');
    fireEvent.click(screen.getByText('save-config'));
    await waitFor(() => expect(updateCommission).toHaveBeenCalled());
    expect(updateCommission.mock.calls[0][1].name).toBe('Edited name');
  });

  it('keeps unsaved edits when another machine turns the commission into a sketch set', async () => {
    updateCommission.mockResolvedValue({});
    await renderPage();
    fireEvent.click(screen.getByText('edit-name'));
    getCommission.mockResolvedValue({ ...COMMISSION, sketchSet: { counts: { text: 1 }, notes: [] } });
    await fireSocket('commission:changed', {});
    await screen.findByRole('heading', { name: 'Sketches' });
    fireEvent.click(screen.getByText('save-config'));
    await waitFor(() => expect(updateCommission).toHaveBeenCalled());
    expect(updateCommission.mock.calls[0][1].name).toBe('Edited name');
  });

  it('asks before an unsaved edit is left behind, but not after a delete', async () => {
    deleteCommission.mockResolvedValue({});
    const open = async () => {
      let view;
      // The heading can render before the effect that initializes the form and its saved snapshot.
      await act(async () => {
        view = render(<MemoryRouter initialEntries={['/creative-commission/cc-1']}><Routes>
          <Route path="/creative-commission/:id" element={<CreativeCommissionDetail />} />
          <Route path="/creative-commission" element={<p>All commissions</p>} />
        </Routes></MemoryRouter>);
      });
      await screen.findByRole('heading', { name: COMMISSION.name });
      await waitFor(() => expect(screen.getByLabelText('form-intent')).toHaveTextContent('An example brief'));
      fireEvent.click(screen.getByText('edit-name'));
      expect(screen.getByText('Save configuration changes before running')).toBeInTheDocument();
      return view;
    };
    const { unmount } = await open();
    fireEvent.click(screen.getByRole('link', { name: 'Commissions' }));
    expect(await screen.findByRole('dialog', { name: 'Unsaved commission changes' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Keep editing' }));
    expect(screen.getByRole('heading', { name: COMMISSION.name })).toBeInTheDocument();
    unmount();
    await open();
    fireEvent.click(screen.getByRole('button', { name: `Delete commission ${COMMISSION.name}` }));
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    expect(await screen.findByText('All commissions')).toBeInTheDocument();
  });

  async function editWithVoiceNavigation() {
    await act(async () => {
      render(<MemoryRouter initialEntries={['/creative-commission/cc-1']}>
        <Link to="/voice/call">Voice Call sidebar</Link>
        <SatPhoneFaceplate isFloating stage="idle" />
        <Routes>
          <Route path="/creative-commission/:id" element={<CreativeCommissionDetail />} />
          <Route path="/voice/call" element={<h1>Voice Call station</h1>} />
        </Routes>
      </MemoryRouter>);
    });
    await screen.findByRole('heading', { name: COMMISSION.name });
    await waitFor(() => expect(screen.getByLabelText('form-intent')).toHaveTextContent('An example brief'));
    fireEvent.click(screen.getByText('edit-name'));
  }

  it.each(['Voice Call sidebar', 'Open full-page Voice Call'])('explains blocked %s navigation above the page and can discard', async (link) => {
    await editWithVoiceNavigation();
    fireEvent.click(screen.getByRole('link', { name: link }));
    const dialog = await screen.findByRole('dialog', { name: 'Unsaved commission changes' });
    expect(within(dialog).getByText('You have unsaved changes to this commission.')).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Keep editing' }));
    expect(screen.getByRole('heading', { name: COMMISSION.name })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('link', { name: link }));
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Discard and leave' }));
    expect(await screen.findByRole('heading', { name: 'Voice Call station' })).toBeInTheDocument();
    expect(updateCommission).not.toHaveBeenCalled();
  });

  it('only leaves via the handset after a successful save, retaining the draft when save fails', async () => {
    await editWithVoiceNavigation();
    const failure = 'Could not save commission';
    updateCommission.mockRejectedValueOnce(new Error(failure));
    fireEvent.click(screen.getByRole('link', { name: 'Open full-page Voice Call' }));
    const dialog = await screen.findByRole('dialog', { name: 'Unsaved commission changes' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save and leave' }));
    expect(await within(dialog).findByText(`Changes were not saved: ${failure}`)).toBeInTheDocument();
    expect(screen.queryByText('Voice Call station')).toBeNull();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Keep editing' }));
    fireEvent.click(screen.getByRole('link', { name: 'Open full-page Voice Call' }));
    const reopened = await screen.findByRole('dialog', { name: 'Unsaved commission changes' });
    expect(within(reopened).queryByText(`Changes were not saved: ${failure}`)).toBeNull();
    updateCommission.mockResolvedValueOnce({ ...COMMISSION, name: 'Edited name' });
    fireEvent.click(within(reopened).getByRole('button', { name: 'Save and leave' }));
    expect(await screen.findByRole('heading', { name: 'Voice Call station' })).toBeInTheDocument();
    expect(updateCommission).toHaveBeenCalledTimes(2);
    expect(updateCommission.mock.calls[1][1]).toMatchObject({ name: 'Edited name' });
  });

  it('does not treat Pause/Resume as an unsaved edit', async () => {
    updateCommission.mockResolvedValue({ ...COMMISSION, enabled: false });
    await renderPage();

    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /Pause commission/i })); });
    expect(runButton().disabled).toBe(false);
  });
});

describe('CreativeCommissionDetail on a device without host control (#26473)', () => {
  beforeEach(() => vi.clearAllMocks());

  it('shows why the read was refused and offers a retry', async () => {
    getCommission.mockRejectedValue(Object.assign(new Error('Use the PortOS computer or sign in'), { status: 403 }));
    await act(async () => { render(<MemoryRouter><CreativeCommissionDetail /></MemoryRouter>); });
    expect(await screen.findByText('Use the PortOS computer or sign in')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
  });
});

describe('CreativeCommissionDetail — RenderPracticeOffer', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    __resetInstanceFeatureCache();
    __resetRenderPracticeOfferCache();
    vi.stubGlobal('IntersectionObserver', class {
      constructor(callback) { this.callback = callback; }
      observe() { this.callback([{ isIntersecting: true }]); }
      disconnect() {}
    });
    getCommission.mockResolvedValue(COMMISSION);
    getCreativeDirectorProjectsByIds.mockResolvedValue([]);
    postMock.getInstanceFeatures.mockResolvedValue({ features: [{ id: 'post', enabled: true }] });
    postMock.getPostStats.mockResolvedValue({ completedToday: false });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('shows RenderPracticeOffer while a manual commission run is in flight and hides it when idle', async () => {
    let resolveRun;
    runCommissionNow.mockImplementationOnce(
      () => new Promise((resolve) => { resolveRun = resolve; }),
    );

    await renderPage();
    expect(screen.queryByRole('link', { name: 'One-minute drill' })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: `Run commission ${COMMISSION.name} now` }));
    const offerLink = await screen.findByRole('link', { name: 'One-minute drill' });
    expect(offerLink).toHaveAttribute('target', '_blank');
    expect(postMock.reportPostFunnelStep).toHaveBeenCalledTimes(1);
    expect(postMock.reportPostFunnelStep).toHaveBeenCalledWith('shown', 'render');

    await act(async () => {
      resolveRun({ status: 'started', commission: COMMISSION });
    });
    expect(screen.queryByRole('link', { name: 'One-minute drill' })).toBeNull();
  });

  it.each(['planning', 'rendering', 'stitching'])(
    'keeps RenderPracticeOffer visible after runCommissionNow resolves while a linked project is %s and hides once complete',
    async (activeStatus) => {
      const startedRun = {
        id: 'run-live',
        projectId: 'cd-live',
        status: 'started',
        trigger: 'manual',
        ranAt: '2026-05-05T10:00:00.000Z',
      };
      getCommission.mockResolvedValue({ ...COMMISSION, runs: [] });
      runCommissionNow.mockResolvedValueOnce({
        status: 'started',
        commission: { ...COMMISSION, runs: [startedRun] },
      });
      getCreativeDirectorProjectsByIds
        .mockResolvedValueOnce([{ id: 'cd-live', status: activeStatus }])
        .mockResolvedValueOnce([{ id: 'cd-live', status: 'complete', finalVideoId: 'vid-1' }]);

      await renderPage();
      expect(screen.queryByRole('link', { name: 'One-minute drill' })).toBeNull();

      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: `Run commission ${COMMISSION.name} now` }));
      });

      expect(await screen.findByRole('link', { name: 'One-minute drill' })).toBeInTheDocument();

      await fireSocket('creative-director:project:changed', { id: 'cd-live' });
      await waitFor(() => expect(screen.queryByRole('link', { name: 'One-minute drill' })).toBeNull());
    },
  );

  it('does not show RenderPracticeOffer when all linked projects are in terminal or idle states', async () => {
    getCreativeDirectorProjectsByIds.mockResolvedValue([
      { id: 'cd-1', status: 'complete' },
      { id: 'cd-2', status: 'paused' },
    ]);
    await renderPage();
    await act(async () => {});
    expect(screen.queryByRole('link', { name: 'One-minute drill' })).toBeNull();
  });
});

describe('CreativeCommissionDetail render gallery fetch errors and retry', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getCommission.mockResolvedValue(COMMISSION);
    getCreativeDirectorProjectsByIds.mockResolvedValue([]);
    listSketches.mockResolvedValue([]);
  });

  it('shows an inline alert and Unavailable status instead of Render removed when initial project fetch fails, and recovers on Retry', async () => {
    getCreativeDirectorProjectsByIds.mockRejectedValueOnce(new Error('CD service down'));
    await renderPage();

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Could not load render details — CD service down');
    expect(screen.queryByText(/no longer available/i)).toBeNull();
    expect(screen.queryByText('Render removed')).toBeNull();
    expect(screen.queryByText('Project deleted')).toBeNull();
    expect(screen.getAllByText('Unavailable').length).toBeGreaterThan(0);

    let resolveRetry;
    getCreativeDirectorProjectsByIds.mockImplementationOnce(
      () => new Promise((resolve) => { resolveRetry = resolve; }),
    );

    const retryBtn = within(alert).getByRole('button', { name: 'Retry' });
    fireEvent.click(retryBtn);

    await waitFor(() => {
      expect(within(alert).getByRole('button', { name: 'Retrying…' })).toBeDisabled();
      expect(within(alert).getByRole('button', { name: 'Retrying…' })).toHaveAttribute('aria-busy', 'true');
    });
    expect(getCreativeDirectorProjectsByIds).toHaveBeenCalledTimes(2);

    await act(async () => {
      resolveRetry([
        { id: 'cd-1', status: 'complete' },
        { id: 'cd-2', status: 'rendering' },
      ]);
    });

    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
    expect(screen.getAllByTestId('preview-cd-1')).toHaveLength(2);
    expect(screen.getByTestId('preview-cd-2')).toHaveTextContent('rendering');
  });

  it('shows an inline sketch load error with Retry on initial sketch failure without collapsing runs or showing Show N sketches', async () => {
    const sketchCommission = {
      ...COMMISSION,
      sketchSet: { counts: { text: 2 }, notes: [] },
      runs: [
        { id: 'run-sketch', projectId: null, status: 'completed', ranAt: '2026-05-03T10:00:00.000Z', sketchIds: ['s-1', 's-2'] },
        { id: 'run-proj', projectId: 'cd-missing', status: 'started', ranAt: '2026-05-02T10:00:00.000Z' },
      ],
    };
    getCommission.mockResolvedValue(sketchCommission);
    getCreativeDirectorProjectsByIds.mockResolvedValue([]);
    listSketches.mockRejectedValueOnce(new Error('Sketches DB offline'));

    await renderPage();

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Could not load sketches — Sketches DB offline');
    expect(screen.queryByRole('button', { name: /Show 2 sketches/i })).toBeNull();
    expect(screen.queryByText(/no longer available/i)).toBeNull();
    expect(screen.queryByText('Render removed')).toBeNull();
    expect(screen.getByText('Unavailable')).toBeInTheDocument();
    expect(screen.getByText('Sketches unavailable')).toBeInTheDocument();

    let resolveRetry;
    listSketches.mockImplementationOnce(
      () => new Promise((resolve) => { resolveRetry = resolve; }),
    );
    fireEvent.click(within(alert).getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(within(alert).getByRole('button', { name: 'Retrying…' })).toBeDisabled());
    expect(screen.queryByText('Render removed')).toBeNull();
    expect(screen.queryByText(/no longer available/i)).toBeNull();
    expect(screen.getByText('Loading…')).toBeInTheDocument();
    expect(screen.getByText('Loading sketches…')).toBeInTheDocument();
    expect(listSketches).toHaveBeenCalledTimes(2);

    await act(async () => {
      resolveRetry([
        { id: 's-1', run_id: 'run-sketch', kind: 'text', status: 'ready', title: 'First sketch', excerpt: 'Hello' },
        { id: 's-2', run_id: 'run-sketch', kind: 'text', status: 'ready', title: 'Second sketch', excerpt: 'World' },
      ]);
    });

    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
    expect(screen.getByRole('heading', { level: 4, name: 'First sketch' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 4, name: 'Second sketch' })).toBeInTheDocument();
    expect(screen.getByText('1 older render is no longer available')).toBeInTheDocument();
  });

  it('does not resurrect an old loaded sketch after its deletion leaves the latest window', async () => {
    const run = { id: 'run-old', projectId: null, status: 'completed', ranAt: '2026-05-03T10:00:00.000Z', sketchIds: ['sketch-old'] };
    const old = { id: 'sketch-old', run_id: run.id, kind: 'text', status: 'ready', title: 'Old loaded idea', excerpt: 'Private prose.' };
    getCommission.mockResolvedValue({ ...COMMISSION, sketchSet: { counts: { text: 1 } }, runs: [run] });
    listSketches.mockResolvedValueOnce([]).mockResolvedValueOnce([old]);
    await renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Show 1 sketches' }));
    expect(await screen.findByText('Old loaded idea')).toBeInTheDocument();
    listSketches.mockResolvedValue([{ id: old.id, status: 'deleted', run_id: run.id }]);
    await fireSocket('creative-sketch:changed', { ids: [old.id] });
    await waitFor(() => expect(screen.queryByText('Old loaded idea')).toBeNull());
    listSketches.mockResolvedValue([]);
    const calls = listSketches.mock.calls.length;
    await fireSocket('creative-sketch:changed', { ids: ['newer'] });
    await waitFor(() => expect(listSketches.mock.calls.length).toBeGreaterThan(calls));
    await act(async () => {});
    expect(screen.queryByText('Old loaded idea')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Show 1 sketches' })).toBeNull();
  });

  it('preserves a surviving single cached sketch across a transient project refresh failure and recovers on Retry', async () => {
    const commissionWithDeletedProject = {
      ...COMMISSION,
      runs: [
        { id: 'run-deleted', projectId: 'cd-deleted', status: 'started', ranAt: '2026-05-03T10:00:00.000Z' },
      ],
    };
    const survivingSketch = {
      id: 's-1',
      run_id: 'run-deleted',
      kind: 'image',
      status: 'ready',
      title: 'Salt on glass',
      media_key: 'image:i-1.png',
      rating: null,
      note: null,
    };
    getCommission.mockResolvedValue(commissionWithDeletedProject);
    listSketches.mockResolvedValue([survivingSketch]);
    getCreativeDirectorProjectsByIds
      .mockResolvedValueOnce([])
      .mockRejectedValueOnce(new Error('Transient CD failure'))
      .mockResolvedValueOnce([]);

    await renderPage();
    expect(await screen.findByRole('button', { name: 'Open Salt on glass' })).toBeInTheDocument();
    expect(screen.getByText('Project deleted')).toBeInTheDocument();
    expect(screen.queryByText(/no longer available/i)).toBeNull();

    await fireSocket('creative-director:project:changed', { id: 'cd-deleted' });

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Could not refresh render details — Transient CD failure');
    expect(screen.getByRole('button', { name: 'Open Salt on glass' })).toBeInTheDocument();
    expect(screen.getByText('Unavailable')).toBeInTheDocument();
    expect(screen.queryByText('Render removed')).toBeNull();
    expect(screen.queryByText(/no longer available/i)).toBeNull();

    fireEvent.click(within(alert).getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
    expect(screen.getByRole('button', { name: 'Open Salt on glass' })).toBeInTheDocument();
    expect(screen.getByText('Project deleted')).toBeInTheDocument();
  });

  it('keeps loaded previews visible and shows a refresh error banner with Retry when a background project refresh fails', async () => {
    getCreativeDirectorProjectsByIds
      .mockResolvedValueOnce([
        { id: 'cd-1', status: 'rendering' },
        { id: 'cd-2', status: 'complete' },
      ])
      .mockRejectedValueOnce(new Error('Network blip'))
      .mockResolvedValueOnce([
        { id: 'cd-1', status: 'complete' },
        { id: 'cd-2', status: 'complete' },
      ]);

    await renderPage();
    await waitFor(() => expect(screen.getAllByTestId('preview-cd-1')).toHaveLength(2));
    expect(screen.getAllByTestId('preview-cd-1')[0]).toHaveTextContent('rendering');

    await fireSocket('creative-director:project:changed', { id: 'cd-1' });

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Could not refresh render details — Network blip');
    // Previously loaded previews remain visible.
    expect(screen.getAllByTestId('preview-cd-1')).toHaveLength(2);
    expect(screen.getByTestId('preview-cd-2')).toHaveTextContent('complete');

    fireEvent.click(within(alert).getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
    expect(screen.getAllByTestId('preview-cd-1')[0]).toHaveTextContent('complete');
  });
});
