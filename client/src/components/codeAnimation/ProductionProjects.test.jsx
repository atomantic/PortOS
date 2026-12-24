import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from '../../lib/router/index.js';

// Ratings stay unloaded (a pending read) unless a test sets them.
vi.mock('../../services/apiImageVideo.js', async (importOriginal) => ({
  ...await importOriginal(),
  listMediaAnnotations: vi.fn(() => new Promise(() => {})),
}));
vi.mock('../../hooks/useProviderModels', () => ({ default: () => ({ providers: [{ id: 'example-provider', name: 'Example agent', type: 'cli', command: 'claude', models: ['example-model'] }] }) }));
vi.mock('../../services/socket', () => ({ default: { on: vi.fn(), off: vi.fn(), emit: vi.fn() } }));
vi.mock('../../services/apiCodeAnimation', () => ({
  preflightCodeAnimationProject: vi.fn(), getCodeAnimationBlenderStarter: vi.fn(), importProductionFilmBundle: vi.fn(),
  findCodeAnimationBlender: vi.fn(), getCodeAnimationExecution: vi.fn(), updateCodeAnimationExecutionTools: vi.fn(), probeCodeAnimationExecution: vi.fn(),
  listCodeAnimationProjects: vi.fn(), deleteCodeAnimationProject: vi.fn(), createCodeAnimationProject: vi.fn(), getCodeAnimationProject: vi.fn(),
  updateCodeAnimationProject: vi.fn(), importCodeAnimationPackage: vi.fn(), acceptCodeAnimationSource: vi.fn(),
  getCodeAnimationProjectBrief: vi.fn(), getCodeAnimationRevisionPackage: vi.fn(), listCodeAnimationProjectHistory: vi.fn(),
  startCodeAnimationStageRun: vi.fn(), cancelCodeAnimationStageRun: vi.fn(),
  getCodeAnimationAcceptance: vi.fn(), acceptCodeAnimationOutput: vi.fn(), createFilm: vi.fn(),
}));
import * as api from '../../services/apiCodeAnimation';
import socket from '../../services/socket';
import ProductionProjects from './ProductionProjects';

const project = {
  id: '00000000-0000-4000-8000-000000000001', title: 'Example Production',
  manifest: {
    title: 'Example Production', brief: { concept: 'A cube hops.', cast: '', onScreenText: '' }, styleGuide: 'Graphic shapes',
    renderer: { kind: 'browser', version: 'example-v1', engine: null },
    format: { width: 1280, height: 720, fps: 24, durationSeconds: 10 }, seed: 7,
    audio: { kind: 'silence' }, entrypoints: [{ role: 'preview', path: 'index.html' }],
    execution: { requested: null, effective: null }, assets: [], events: [], shots: [],
  },
  budgets: { iterations: 3, timeSeconds: 123, tokens: 4321, renderSeconds: 45, diskBytes: 123456 },
  localSettings: { providerId: 'example-provider', model: 'example-model', mode: 'cli', effort: 'high' },
  acceptedRevisionId: null, candidateRevisionId: '00000000-0000-4000-8000-000000000002',
};
const page = (items = []) => ({ items, nextCursor: null });
const execution = (overrides = {}) => ({
  platform: 'darwin', mechanism: { id: 'macos-seatbelt', supported: true, reason: null }, probe: null,
  tools: { blender: { executable: null, problem: 'Not configured.' } },
  lanes: { browser: { mechanism: 'chromium-cdp-sandbox' }, blender: { ready: false, reason: 'Blender: Not configured.' } },
  ...overrides,
});
const executionPanel = () => screen.getByText('Blender setup', { selector: 'summary', exact: false }).closest('details');
const renderPage = (entry = '/code-animation/production/' + project.id) => render(
  <MemoryRouter initialEntries={[entry]}><Routes>
    <Route path="/code-animation/production" element={<ProductionProjects />} />
    <Route path="/code-animation/production/:projectId" element={<ProductionProjects />} />
    <Route path="/code-animation/production/films/:filmId/shots" element={<p>Imported Film opened</p>} />
  </Routes></MemoryRouter>
);
beforeEach(() => {
  vi.resetAllMocks();
  api.listCodeAnimationProjects.mockResolvedValue(page([project]));
  api.getCodeAnimationProject.mockResolvedValue(project);
  api.listCodeAnimationProjectHistory.mockResolvedValue(page());
  api.getCodeAnimationExecution.mockResolvedValue(execution());
  api.findCodeAnimationBlender.mockResolvedValue({ candidates: [] });
  api.getCodeAnimationAcceptance.mockResolvedValue({ accepted: null, runs: [] });
});

describe('Production project rendered interactions', () => {
  it('imports a Production Film bundle and opens the restored workspace', async () => {
    const user = userEvent.setup();
    api.importProductionFilmBundle.mockResolvedValue({ project: { id: 'imported-film' } });
    renderPage('/code-animation/production');
    const file = new File(['fictional bundle'], 'film.zip', { type: 'application/zip' });
    await user.upload(await screen.findByLabelText('Import Production Film bundle'), file);
    expect(await screen.findByText('Imported Film opened')).toBeInTheDocument();
    expect(api.importProductionFilmBundle).toHaveBeenCalledWith(file, { silent: true });
  });
  it('starts from saved settings, immediately displays revision-bound audio, and keeps older evidence visibly stale', async () => {
    const user = userEvent.setup();
    api.listCodeAnimationProjectHistory.mockResolvedValue(page([{ id: 'example-sound-run', status: 'completed', data: {
      kind: 'production-stages', stages: [], soundtrack: { revisionId: 'old-revision', packageHash: 'example-bound-hash',
        artifact: { relativePath: 'code-animations/projects/example/runs/example/artifacts/sound-example.wav' },
        measured: { durationMs: 2000, sampleRate: 48000 }, events: [{ label: 'Impact', firstSeconds: 0.5, frame: 6 }],
        unverified: [{ dimension: 'hearing', reason: 'Listening quality is unverified.' }] },
      output: { path: '/data/videos/example.mp4', audioEvidence: { decodedDurationSeconds: 2 } },
    } }]));
    api.startCodeAnimationStageRun.mockResolvedValue({ id: 'example-live-run', status: 'running', kind: 'production-stages', stages: [] });
    api.preflightCodeAnimationProject.mockResolvedValue({ capabilities: {} });
    renderPage();
    expect(await screen.findByText('Sound evidence belongs to an older revision.')).toBeInTheDocument();
    expect(screen.getByLabelText('Production soundtrack preview')).toHaveAttribute('src', '/data/code-animations/projects/example/runs/example/artifacts/sound-example.wav');
    expect(screen.getByLabelText('Production final film')).toHaveAttribute('src', '/data/videos/example.mp4');
    expect(screen.getByText(/Final MP4 audio decoded and measured/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Run production stages' }));
    await user.click(await screen.findByRole('button', { name: 'Start run' }));
    expect(api.startCodeAnimationStageRun).toHaveBeenCalledWith(project.id, {}, { silent: true });
    expect(await screen.findByRole('button', { name: 'Cancel run' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Run production stages' })).toBeDisabled();
  });

  it('opens a URL-selected detail and applies accepted-source responses immediately', async () => {
    const user = userEvent.setup();
    renderPage();
    expect(await screen.findByLabelText('Film brief')).toHaveValue('A cube hops.');
    api.acceptCodeAnimationSource.mockResolvedValue({ ...project, acceptedRevisionId: project.candidateRevisionId, candidateRevisionId: null });
    await user.click(screen.getByRole('button', { name: 'Accept candidate source' }));
    expect(await screen.findByRole('button', { name: 'Export accepted package' })).toBeEnabled();
    expect(screen.queryByRole('button', { name: 'Accept candidate source' })).toBeNull();
    expect(api.acceptCodeAnimationSource).toHaveBeenCalledWith(project.id, project.candidateRevisionId, { silent: true });
    expect(api.getCodeAnimationProject).toHaveBeenCalledTimes(1);
  });

  it('gates imports on saved budgets and stages package responses without execution', async () => {
    const user = userEvent.setup();
    renderPage();
    const tokenInput = await screen.findByLabelText('Tokens');
    await user.clear(tokenInput); await user.type(tokenInput, '5555');
    expect(screen.getByLabelText('Import source package as a new candidate')).toBeDisabled();
    const saved = { ...project, budgets: { ...project.budgets, tokens: 5555 } };
    api.updateCodeAnimationProject.mockResolvedValue(saved);
    await user.click(screen.getByRole('button', { name: 'Save settings' }));
    await waitFor(() => expect(screen.getByLabelText('Import source package as a new candidate')).toBeEnabled());
    expect(api.updateCodeAnimationProject).toHaveBeenCalledWith(project.id, expect.objectContaining({ budgets: saved.budgets }), { silent: true });
    const source = { schemaVersion: 1, revisionHash: 'example-hash' };
    const file = new File([JSON.stringify(source)], 'example.json', { type: 'application/json' });
    file.text = async () => JSON.stringify(source);
    api.importCodeAnimationPackage.mockResolvedValue({
      project: saved, runId: 'example-run', executed: false,
      revision: { id: saved.candidateRevisionId, packageHash: 'example-hash', totalBytes: 128, createdAt: '2026-01-01T00:00:00Z' },
    });
    await user.upload(screen.getByLabelText('Import source package as a new candidate'), file);
    expect(await screen.findByText('example-hash')).toBeInTheDocument();
    expect(screen.getByText(/Source execution: None/)).toBeInTheDocument();
    expect(api.importCodeAnimationPackage).toHaveBeenCalledWith(project.id, source, { silent: true });
  });

  it('confirms before starting a stage run, then shows live stages, unverified dimensions, cancel and resume', async () => {
    const user = userEvent.setup();
    const stage = (key, extra = {}) => ({ key, stageRunId: key + '-id', status: 'completed', ...extra });
    const runData = (overrides = {}) => ({
      kind: 'production-stages', spent: { elapsedMs: 2000, iterations: 0 }, budgets: project.budgets, resumable: false, findings: [],
      stages: [stage('style-frame', { artifacts: [{ atSeconds: 1, relativePath: 'code-animations/example/style.png' }] }), stage('inspect', { verified: ['audio'] })],
      verdict: { status: 'pass', reason: null, unverified: [{ dimension: 'semantic-visual', reason: 'No visual reviewer pass ran.' }] },
      ...overrides,
    });
    const stopped = { id: 'run-stopped', status: 'canceled', createdAt: '2026-01-01T00:00:00Z', data: runData({ resumable: true, stopReason: 'canceled' }) };
    api.listCodeAnimationProjectHistory.mockResolvedValue(page([stopped]));
    api.preflightCodeAnimationProject.mockResolvedValue({ problems: [], capabilities: { imageInputAccepted: true } });
    api.startCodeAnimationStageRun.mockResolvedValue({ id: 'run-new', status: 'running', ...runData() });
    renderPage();
    expect(await screen.findByText(/Unverified: semantic-visual/)).toBeInTheDocument();
    expect(screen.getByText('Verified: audio')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Style frame at 1s' })).toHaveAttribute('href', '/data/code-animations/example/style.png');

    await user.click(screen.getByRole('button', { name: 'Run production stages' }));
    expect(api.startCodeAnimationStageRun).not.toHaveBeenCalled();
    expect(await screen.findByText(/A repair calls/)).toHaveTextContent('example-provider');
    await user.click(screen.getByLabelText(/visual review/));
    await user.click(screen.getByRole('button', { name: 'Start run' }));
    await waitFor(() => expect(api.startCodeAnimationStageRun).toHaveBeenCalledWith(project.id, { visualReview: true }, { silent: true }));

    expect(screen.getByRole('button', { name: 'Resume run' })).toBeDisabled();
    api.cancelCodeAnimationStageRun.mockResolvedValue({ id: 'run-new', canceling: true });
    await user.click(screen.getByRole('button', { name: 'Cancel run' }));
    expect(api.cancelCodeAnimationStageRun).toHaveBeenCalledWith(project.id, 'run-new', { silent: true });
    api.listCodeAnimationProjectHistory.mockResolvedValue(page([{ id: 'run-new', status: 'canceled', data: runData() }, stopped]));
    await act(async () => {
      for (const [event, handler] of socket.on.mock.calls) if (event === 'code-animation:changed') handler({ id: project.id });
    });
    await waitFor(() => expect(screen.getByRole('button', { name: 'Resume run' })).toBeEnabled());
    await user.click(screen.getByRole('button', { name: 'Resume run' }));
    await waitFor(() => expect(api.startCodeAnimationStageRun).toHaveBeenCalledWith(project.id, { resumeFromRunId: 'run-stopped' }, { silent: true }));
    expect(screen.queryByText(/Package import/)).toBeNull();
  });

  it('targets the Blender version this server last checked when switching a project to Blender', async () => {
    const user = userEvent.setup();
    renderPage();
    await screen.findByLabelText('Renderer');
    api.getCodeAnimationExecution.mockResolvedValue(execution({ probe: { passed: true, checks: [], tools: { blender: { passed: true, version: '4.2.0' } } } }));
    await user.selectOptions(screen.getByLabelText('Renderer'), 'blender');
    await waitFor(() => expect(screen.getByLabelText('Renderer version')).toHaveValue('4.2.0'));
  });

  it('preserves the authoring pin across renderer edits and checks only saved settings', async () => {
    const user = userEvent.setup();
    renderPage();
    await screen.findByLabelText('Renderer');
    await user.selectOptions(screen.getByLabelText('Renderer'), 'blender');
    expect(screen.getByRole('button', { name: 'Check saved authoring settings' })).toBeDisabled();
    api.updateCodeAnimationProject.mockImplementation(async (_id, input) => ({ ...project, ...input }));
    await user.click(screen.getByRole('button', { name: 'Save settings' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Check saved authoring settings' })).toBeEnabled());
    expect(api.updateCodeAnimationProject).toHaveBeenCalledWith(project.id, expect.objectContaining({ localSettings: project.localSettings, manifest: expect.objectContaining({ renderer: expect.objectContaining({ kind: 'blender' }) }) }), { silent: true });
    api.preflightCodeAnimationProject.mockResolvedValue({ problems: ['Example unsupported effort'], resolved: null, notes: ['Settings preview only.'] });
    await user.click(screen.getByRole('button', { name: 'Check saved authoring settings' }));
    expect(await screen.findByText('Example unsupported effort')).toBeInTheDocument();
    expect(screen.getByText(/Actual execution settings remain unverified/)).toBeInTheDocument();
    await user.selectOptions(screen.getByLabelText('Renderer'), 'browser');
    expect(screen.queryByText('Example unsupported effort')).not.toBeInTheDocument();
  });

  it('creates an opt-in project and navigates to its durable detail URL', async () => {
    const user = userEvent.setup();
    api.createCodeAnimationProject.mockResolvedValue(project);
    renderPage('/code-animation/production');
    await user.click(await screen.findByRole('button', { name: 'More ways to start' }));
    await user.click(await screen.findByRole('menuitem', { name: 'New package project' }));
    await user.type(await screen.findByLabelText('Title'), 'Example Production');
    await user.click(screen.getByRole('button', { name: 'Create package project' }));
    expect(await screen.findByRole('button', { name: 'Save settings' })).toBeInTheDocument();
    expect(api.getCodeAnimationProject).toHaveBeenCalledWith(project.id, expect.objectContaining({ silent: true }));
  });

  // Regression: Trusted local could not be saved or checked until a box under a host-access warning was ticked.
  it('saves and checks Trusted local on the mode alone, still only after saving', async () => {
    const user = userEvent.setup();
    const path = '/Applications/Example.app/Contents/MacOS/Blender';
    const saved = (executionMode, blender) => execution({
      executionMode, mechanism: { supported: false, reason: 'Unavailable' }, tools: { blender: { executable: path, problem: null, engine: 'CYCLES' } },
      lanes: { browser: { mechanism: 'chromium-cdp-sandbox' }, blender },
    });
    api.getCodeAnimationExecution.mockResolvedValue(saved('contained', { ready: false, reason: 'Unavailable' }));
    renderPage('/code-animation/production');
    await screen.findByLabelText('Execution mode');
    const check = () => screen.getByRole('button', { name: 'Run execution check' });
    expect(check()).toBeDisabled();
    await user.selectOptions(screen.getByLabelText('Execution mode'), 'trusted-local');
    expect(within(executionPanel()).queryByRole('checkbox')).not.toBeInTheDocument();
    expect(executionPanel()).not.toHaveTextContent(/not containment|trust the source/);
    expect(check()).toBeDisabled();
    const trusted = saved('trusted-local', { ready: false, reason: 'Run the execution check.' });
    api.updateCodeAnimationExecutionTools.mockResolvedValue(trusted);
    await user.click(screen.getByRole('button', { name: 'Save tool' }));
    expect(api.updateCodeAnimationExecutionTools).toHaveBeenCalledWith({ blender: { executable: path, executionMode: 'trusted-local', engine: 'CYCLES' } }, { silent: true });
    await waitFor(() => expect(check()).toBeEnabled());
    expect(api.probeCodeAnimationExecution).not.toHaveBeenCalled();
    api.probeCodeAnimationExecution.mockResolvedValue({ ...trusted,
      probe: { passed: true, contained: false, refused: null, checks: [], tools: { blender: { passed: true, detail: 'Cycles / CPU test scene rendered.' } } },
      lanes: { ...trusted.lanes, blender: { ready: true, reason: null } } });
    await user.click(check());
    expect(await screen.findByText(/Ready for production rendering/)).toBeInTheDocument();
    expect(api.probeCodeAnimationExecution).toHaveBeenCalledTimes(1);
  });

  it('shows a ready Blender without asking for its path when PortOS leaves the path out', async () => {
    api.getCodeAnimationExecution.mockResolvedValue(execution({
      executionMode: 'trusted-local', tools: { blender: { problem: null, engine: 'CYCLES' } },
      lanes: { browser: { mechanism: 'chromium-cdp-sandbox' }, blender: { ready: true, reason: null } },
    }));
    renderPage('/code-animation/production');
    expect(await screen.findByText(/Changing Blender setup needs an operator session/)).toBeInTheDocument();
    expect(screen.getByText(/Ready for production rendering/)).toBeInTheDocument();
    expect(executionPanel()).not.toHaveTextContent(/Enter a Blender executable path|Looking for installed Blender/);
    expect(screen.queryByLabelText('Blender executable (operator-owned)')).not.toBeInTheDocument();
    expect(api.findCodeAnimationBlender).not.toHaveBeenCalled();
    for (const name of ['Save tool', 'Run execution check']) expect(screen.getByRole('button', { name })).toBeDisabled();
  });

  it('says contained mode has no GPU, and warns when EEVEE is selected', async () => {
    const user = userEvent.setup();
    const notice = 'Contained mode has no GPU: EEVEE needs Trusted local mode.';
    api.getCodeAnimationExecution.mockResolvedValue(execution({ containedGpuNotice: notice }));
    renderPage('/code-animation/production');
    await screen.findByLabelText('Execution mode');
    expect(screen.getByText(notice)).not.toHaveClass('text-port-warning');
    await user.selectOptions(screen.getByLabelText('Render engine'), 'BLENDER_EEVEE_NEXT');
    expect(screen.getByText(notice)).toHaveClass('text-port-warning');
    await user.selectOptions(screen.getByLabelText('Execution mode'), 'trusted-local');
    expect(screen.queryByText(notice)).not.toBeInTheDocument();
  });

  it('makes clear that passed supervision checks did not test an unconfigured Blender', async () => {
    const user = userEvent.setup();
    api.getCodeAnimationExecution.mockResolvedValue(execution({
      executionMode: 'trusted-local',
      tools: { blender: { executable: null, problem: 'Not configured.', engine: 'BLENDER_EEVEE_NEXT' } },
      probe: { passed: true, contained: false, refused: null, tools: {}, checks: [
        { id: 'time', passed: true, detail: 'Time limit passed.' },
        { id: 'disk', passed: true, detail: 'Disk limit passed.' },
        { id: 'memory', passed: true, detail: 'Memory limit passed.' },
        { id: 'cancel', passed: true, detail: 'Cancellation passed.' },
      ] },
    }));
    renderPage('/code-animation/production');
    const path = await screen.findByLabelText('Blender executable (operator-owned)');
    expect(path).toHaveValue('');
    expect(path).toHaveAttribute('placeholder', 'Enter the Blender executable path');
    expect(screen.getByText(/Enter a Blender executable path and select Save tool/)).toBeInTheDocument();
    expect(screen.getByText('Supervision checks passed: 4 of 4')).toBeInTheDocument();
    expect(screen.getByText('Blender test render: Not run.')).toBeInTheDocument();
    const check = screen.getByRole('button', { name: 'Run execution check' });
    expect(check).toBeDisabled();
    await user.click(check);
    expect(api.probeCodeAnimationExecution).not.toHaveBeenCalled();
  });

  it('shows the executable problem when a previously saved path is no longer valid', async () => {
    api.getCodeAnimationExecution.mockResolvedValue(execution({
      tools: { blender: { executable: null, problem: 'The executable was not found.' } },
      lanes: { browser: { mechanism: 'chromium-cdp-sandbox' }, blender: { ready: false, reason: 'Blender: The executable was not found.' } },
    }));
    renderPage('/code-animation/production');
    expect(await screen.findByText(/The executable was not found\. Enter a Blender executable path and select Save tool/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Run execution check' })).toBeDisabled();
  });

  it('reports refused containment and checks only a saved operator tool path', async () => {
    const user = userEvent.setup();
    renderPage('/code-animation/production');
    expect(await screen.findByText('Blender: Not configured.')).toBeInTheDocument();
    const path = '/Applications/Example.app/Contents/MacOS/Blender';
    await user.type(screen.getByLabelText('Blender executable (operator-owned)'), path);
    expect(screen.getByRole('button', { name: 'Run execution check' })).toBeDisabled();
    const saved = execution({ tools: { blender: { executable: path, problem: null } }, lanes: { browser: { mechanism: 'chromium-cdp-sandbox' }, blender: { ready: false, reason: 'Run the containment check.' } } });
    api.updateCodeAnimationExecutionTools.mockResolvedValue(saved);
    await user.click(screen.getByRole('button', { name: 'Save tool' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Run execution check' })).toBeEnabled());
    expect(api.updateCodeAnimationExecutionTools).toHaveBeenCalledWith({ blender: { executable: path, executionMode: 'contained', engine: 'CYCLES' } }, { silent: true });
    api.probeCodeAnimationExecution.mockResolvedValue({ ...saved,
      probe: { passed: true, refused: null, checks: [{ id: 'network', passed: true, detail: 'Outbound network was refused by the sandbox.' }],
        tools: { blender: { passed: false, detail: 'Blender did not start under containment (failed: exit).' } } },
      lanes: { ...saved.lanes, blender: { ready: false, reason: 'Blender did not start under containment.' } } });
    await user.click(screen.getByRole('button', { name: 'Run execution check' }));
    expect(await screen.findByText('Containment checks passed: 1 of 1')).toBeInTheDocument();
    expect(screen.getByText(/Blender test render: Failed/)).toBeInTheDocument();
    expect(screen.getByText('Blender did not start under containment.')).toBeInTheDocument();
    api.probeCodeAnimationExecution.mockResolvedValue({ ...saved,
      probe: { passed: true, refused: null, checks: [], tools: { blender: { passed: true, detail: 'Cycles / CPU test scene rendered.' } } },
      lanes: { ...saved.lanes, blender: { ready: true, reason: null } } });
    await user.click(screen.getByRole('button', { name: 'Run execution check' }));
    expect(await screen.findByText(/Ready for production rendering/)).toBeInTheDocument();
    expect(screen.getByText(/Blender test render: Passed.*Cycles \/ CPU test scene rendered/)).toBeInTheDocument();
  });

  it('opens the new-film form on an empty index and creates a named film', async () => {
    const user = userEvent.setup();
    api.listCodeAnimationProjects.mockResolvedValue(page([]));
    api.createFilm.mockResolvedValue({ id: 'example-film' });
    renderPage('/code-animation/production');
    expect(await screen.findByText(/No productions yet/)).toBeInTheDocument();
    expect(screen.queryByText('All results loaded')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Cancel' })).toBeNull();
    await user.type(screen.getByLabelText('Film title'), 'Example film');
    await user.click(screen.getByRole('button', { name: 'Create film' }));
    expect(await screen.findByText('Imported Film opened')).toBeInTheDocument();
    expect(api.createFilm).toHaveBeenCalledWith({ title: 'Example film', timeline: { durationSec: 60, fps: 24 } }, { silent: true });
  });

  it('lists projects as cards and keeps the new-film form closed until asked', async () => {
    const user = userEvent.setup();
    renderPage('/code-animation/production');
    expect(await screen.findByRole('link', { name: /Example Production/ })).toHaveAttribute('href', `/code-animation/production/${project.id}`);
    expect(screen.queryByLabelText('Film title')).toBeNull();
    await user.click(screen.getByRole('button', { name: 'New film' }));
    expect(screen.getByLabelText('Film title')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByLabelText('Film title')).toBeNull();
    expect(executionPanel().open).toBe(false);
  });

  it('deletes a package after asking, returns to Productions, and drops one deleted elsewhere from the list', async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole('button', { name: 'Delete production' }));
    const confirm = within(screen.getByRole('group', { name: 'Confirm deleting Example Production' }));
    expect(confirm.getByText(/Finished videos in Media History.*are kept/)).toBeInTheDocument();
    api.deleteCodeAnimationProject.mockRejectedValueOnce(new Error('A job is still running for this production.'));
    await user.click(confirm.getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(confirm.getByRole('button', { name: 'Delete' })).toBeEnabled());
    const other = { ...project, id: '00000000-0000-4000-8000-000000000009', title: 'Another production' };
    api.listCodeAnimationProjects.mockResolvedValue(page([other]));
    api.deleteCodeAnimationProject.mockResolvedValue({ id: project.id, deleted: true });
    await user.click(confirm.getByRole('button', { name: 'Delete' }));
    expect(api.deleteCodeAnimationProject).toHaveBeenLastCalledWith(project.id, { silent: true });
    expect(await screen.findByRole('link', { name: /Another production/ })).toBeInTheDocument();

    api.listCodeAnimationProjects.mockResolvedValue(page([]));
    await act(async () => {
      for (const [event, handler] of socket.on.mock.calls) if (event === 'code-animation:changed') handler({ id: other.id, kind: 'deleted' });
    });
    expect(await screen.findByText(/No productions yet/)).toBeInTheDocument();
  });

  it('links an open package project back to the index and leaves Blender setup to the index for the browser renderer', async () => {
    renderPage();
    expect(await screen.findByRole('link', { name: 'Productions' })).toHaveAttribute('href', '/code-animation/production');
    expect(screen.queryByText('Blender setup', { selector: 'summary', exact: false })).toBeNull();
  });

  it('opens a link to Blender execution while allowing the panel to be closed', async () => {
    const user = userEvent.setup();
    const scroll = vi.spyOn(Element.prototype, 'scrollIntoView').mockImplementation(() => {});
    renderPage('/code-animation/production#blender-execution');
    await screen.findByLabelText('Execution mode');
    await waitFor(() => expect(executionPanel().open).toBe(true));
    const summary = screen.getByText('Blender setup', { selector: 'summary', exact: false });
    expect(scroll).toHaveBeenCalledWith({ block: 'start' });
    expect(scroll.mock.instances).toContain(executionPanel());
    expect(summary).toHaveFocus();
    await user.click(summary);
    await waitFor(() => expect(executionPanel().open).toBe(false));
    scroll.mockRestore();
  });

  it('opens Blender execution when the selected project renders with Blender and the lane is not ready', async () => {
    const blender = { ...project, manifest: { ...project.manifest, renderer: { kind: 'blender', version: '4.2.0', engine: 'CYCLES' } } };
    api.listCodeAnimationProjects.mockResolvedValue(page([blender]));
    api.getCodeAnimationProject.mockResolvedValue(blender);
    renderPage(`/code-animation/production/${blender.id}`);
    expect(await screen.findByLabelText('Execution mode')).toBeInTheDocument();
    expect(executionPanel().open).toBe(true);
    expect(screen.getByText('Blender: Not configured.')).toBeInTheDocument();
  });
});
