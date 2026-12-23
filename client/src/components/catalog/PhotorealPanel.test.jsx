import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from '../../lib/router/index.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import PhotorealPanel from './PhotorealPanel';
import { cancelCatalogPhotorealRender, draftCatalogPhotorealLook, getCatalogPhotoreal, getCatalogPhotorealTextures, installCatalogPhotorealTexture, searchCatalogPhotorealTextures, openCatalogPhotorealBlend, previewCatalogPhotorealLookPrompt, saveCatalogGreybox, saveCatalogPhotorealLook, startCatalogPhotorealRender } from '../../services/apiCatalog';
import { findCodeAnimationBlender, getCodeAnimationExecution, probeCodeAnimationExecution, updateCodeAnimationExecutionTools } from '../../services/apiCodeAnimation';
import { copyToClipboard } from '../../lib/clipboard';
import { findEnabledByRole } from '../../test/enabledBarrier';

const { handlers } = vi.hoisted(() => ({ handlers: new Map() }));
vi.mock('../../services/socket', () => ({ default: { on: (event, handler) => handlers.set(event, handler), off: (event) => handlers.delete(event) } }));
vi.mock('../../services/apiCatalog', () => ({
  cancelCatalogPhotorealRender: vi.fn(), getCatalogPhotoreal: vi.fn(), openCatalogPhotorealBlend: vi.fn(), saveCatalogGreybox: vi.fn(), startCatalogPhotorealRender: vi.fn(),
  draftCatalogPhotorealLook: vi.fn(), previewCatalogPhotorealLookPrompt: vi.fn(), saveCatalogPhotorealLook: vi.fn(),
  getCatalogPhotorealTextures: vi.fn(async () => ({ installed: [] })), searchCatalogPhotorealTextures: vi.fn(), installCatalogPhotorealTexture: vi.fn(),
}));
vi.mock('../../services/apiCodeAnimation', () => ({
  findCodeAnimationBlender: vi.fn(), getCodeAnimationExecution: vi.fn(), probeCodeAnimationExecution: vi.fn(), updateCodeAnimationExecutionTools: vi.fn(),
}));
vi.mock('../../lib/clipboard', () => ({ copyToClipboard: vi.fn() }));
vi.mock('../musicVideo/MusicVideoLlmPicker', () => ({ default: () => null }));
vi.mock('../ui/Toast');
vi.mock('../MediaImage', () => ({ default: (props) => <img alt={props.alt} src={props.src} /> }));

const greybox = {
  source: 'spec', parts: [{ id: 'floor', type: 'box', size: [1, 1, 1] }],
  shots: [{ id: 'wide', label: 'Wide', aspect: '16:9' }, { id: 'booth', label: 'Booth', aspect: '9:16' }],
};
const record = { id: 'plc-example', payload: { greybox } };
const render1 = { mediaKey: 'wide-render.png', kind: 'reference', role: 'photoreal:wide', caption: 'Example Rink: Wide', createdAt: '2026-01-02' };
const blenderPath = '/Applications/Example.app/Contents/MacOS/Blender';
const execution = (ready = true) => ({
  platform: 'darwin', mechanism: { id: 'macos-seatbelt', supported: true }, executionMode: 'contained', probe: null,
  tools: { blender: { executable: ready ? blenderPath : null, engine: 'CYCLES', problem: ready ? null : 'Not configured.' } },
  lanes: { browser: { mechanism: 'chromium-cdp-sandbox' }, blender: ready ? { ready: true, reason: null } : { ready: false, reason: 'Blender: Not configured.' } },
});

const show = (props = {}) => render(<MemoryRouter><PhotorealPanel record={record} media={[render1]} {...props} /></MemoryRouter>);

beforeEach(() => {
  vi.resetAllMocks(); handlers.clear();
  try { localStorage.clear(); } catch { /* storage unavailable */ }
  previewCatalogPhotorealLookPrompt.mockResolvedValue({ sentPrompt: 'composed', promptAdditions: [] });
  getCatalogPhotoreal.mockResolvedValue({ job: null, blendUrl: '/api/catalog/ingredients/plc-example/photoreal/blend', blenderVersion: '5.2.3' });
  getCodeAnimationExecution.mockResolvedValue(execution());
  findCodeAnimationBlender.mockResolvedValue({ candidates: [] });
});

describe('PhotorealPanel', () => {
  it('lets an installed Blender be selected, saved and checked inline before rendering', async () => {
    getCatalogPhotoreal.mockResolvedValue({ job: null, blendUrl: null, blenderVersion: null });
    getCodeAnimationExecution.mockResolvedValue(execution(false));
    findCodeAnimationBlender.mockResolvedValue({ candidates: [{ executable: blenderPath, version: '5.2.3' }] });
    const saved = { ...execution(false), tools: { blender: { executable: blenderPath, engine: 'CYCLES', problem: null } },
      lanes: { ...execution(false).lanes, blender: { ready: false, reason: 'Run the execution check.' } } };
    updateCodeAnimationExecutionTools.mockResolvedValue(saved);
    probeCodeAnimationExecution.mockResolvedValue(execution());
    show();
    expect(screen.getByRole('button', { name: 'Render 2 cameras' })).toBeDisabled();
    fireEvent.click(await screen.findByRole('button', { name: 'Select Blender 5.2.3' }));
    expect(screen.getByLabelText('Blender executable')).toHaveValue(blenderPath);
    fireEvent.click(screen.getByRole('button', { name: 'Save Blender' }));
    await waitFor(() => expect(updateCodeAnimationExecutionTools).toHaveBeenCalledWith({ blender: {
      executable: blenderPath, executionMode: 'contained', engine: 'CYCLES',
    } }, { silent: true }));
    fireEvent.click(await screen.findByRole('button', { name: 'Check Blender' }));
    await waitFor(() => expect(probeCodeAnimationExecution).toHaveBeenCalled());
    await waitFor(() => expect(screen.getByRole('button', { name: 'Render 2 cameras' })).toBeEnabled());
  });

  it('reopens inline setup when readiness changes before a render request', async () => {
    getCodeAnimationExecution.mockResolvedValueOnce(execution()).mockResolvedValueOnce(execution(false));
    startCatalogPhotorealRender.mockRejectedValueOnce(Object.assign(new Error('Blender: Not configured.'), { code: 'CODE_ANIMATION_BLENDER_NOT_READY' }));
    show();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Render 2 cameras' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'Render 2 cameras' }));
    expect(await screen.findByText(/Select an installed Blender or enter its path/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Render 2 cameras' })).toBeDisabled();
  });

  it('keeps setup stable during a rejected render and explains that it must be retried', async () => {
    let rejectRender;
    startCatalogPhotorealRender.mockImplementation(() => new Promise((_resolve, reject) => { rejectRender = reject; }));
    show();
    const renderButton = screen.getByRole('button', { name: 'Render 2 cameras' });
    await waitFor(() => expect(renderButton).toBeEnabled());
    fireEvent.click(screen.getByText('Blender setup', { selector: 'summary', exact: false }));
    const field = screen.getByLabelText('Blender executable');
    fireEvent.click(renderButton);
    await waitFor(() => expect(rejectRender).toBeTypeOf('function'));
    expect(field).toBeDisabled();
    await act(async () => rejectRender(Object.assign(new Error('The check changed.'), { code: 'CODE_ANIMATION_BLENDER_NOT_READY' })));
    expect(await screen.findByRole('alert')).toHaveTextContent('Check the setup, then try again.');
    await waitFor(() => expect(renderButton).toBeEnabled());
    fireEvent.click(screen.getByText('Blender setup', { selector: 'summary', exact: false }));
    expect(screen.getByLabelText('Blender executable')).toHaveValue(blenderPath);
  });

  it('explains when the selected camera engine has not been checked', async () => {
    show();
    expect(await screen.findByText(/Blender was checked with Cycles CPU; EEVEE GPU has not been checked/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Open Blender setup' }));
    expect(screen.getByLabelText('Render engine')).toHaveValue('CYCLES');
    fireEvent.click(screen.getByRole('button', { name: 'Cycles final' }));
    expect(screen.queryByText(/EEVEE GPU has not been checked/)).not.toBeInTheDocument();
  });

  it('says contained mode has no GPU and blocks an EEVEE render', async () => {
    const notice = 'Contained mode has no GPU: EEVEE needs Trusted local mode.';
    getCodeAnimationExecution.mockResolvedValue({ ...execution(true), executionMode: 'contained', containedGpuNotice: notice });
    show();
    expect((await screen.findAllByText(notice)).length).toBeGreaterThan(0);
    expect(screen.queryByText(/EEVEE GPU has not been checked/)).not.toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Render 2 cameras' })).toBeDisabled());
    fireEvent.click(screen.getByRole('button', { name: 'Cycles final' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Render 2 cameras' })).toBeEnabled());
  });

  it('asks for a check when Blender is already saved but not ready', async () => {
    getCodeAnimationExecution.mockResolvedValue({ ...execution(false), tools: { blender: { executable: blenderPath, engine: 'CYCLES', problem: null } } });
    show();
    expect(await screen.findByText('Blender is saved. Select Check Blender before rendering.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Check Blender' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Save Blender' })).toBeDisabled();
  });

  it('does not render with unsaved or in-flight Blender settings', async () => {
    show();
    const renderButton = screen.getByRole('button', { name: 'Render 2 cameras' });
    await waitFor(() => expect(renderButton).toBeEnabled());
    fireEvent.click(screen.getByText('Blender setup', { selector: 'summary', exact: false }));
    const field = screen.getByLabelText('Blender executable');
    fireEvent.change(field, { target: { value: '/Applications/Another.app/Contents/MacOS/Blender' } });
    await waitFor(() => expect(renderButton).toBeDisabled());
    expect(screen.getByText('Unsaved changes')).toBeInTheDocument();
    expect(screen.getByText('Save the changes, then check Blender before rendering.')).toBeInTheDocument();
    fireEvent.change(field, { target: { value: blenderPath } });
    await waitFor(() => expect(renderButton).toBeEnabled());
    fireEvent.change(field, { target: { value: '/Applications/Another.app/Contents/MacOS/Blender' } });
    let finishSave;
    updateCodeAnimationExecutionTools.mockImplementation(() => new Promise(resolve => { finishSave = resolve; }));
    fireEvent.click(screen.getByRole('button', { name: 'Save Blender' }));
    await waitFor(() => expect(finishSave).toBeTypeOf('function'));
    expect(renderButton).toBeDisabled();
    expect(screen.getByText('Saving Blender…')).toBeInTheDocument();
    await act(async () => finishSave({ ...execution(false), tools: { blender: { executable: '/Applications/Another.app/Contents/MacOS/Blender', engine: 'CYCLES', problem: null } } }));
    expect(renderButton).toBeDisabled();
    expect(startCatalogPhotorealRender).not.toHaveBeenCalled();
    expect(screen.getByText('Blender is saved. Select Check Blender before rendering.')).toBeInTheDocument();
    probeCodeAnimationExecution.mockResolvedValue(execution());
    fireEvent.click(screen.getByRole('button', { name: 'Check Blender' }));
    await waitFor(() => expect(renderButton).toBeEnabled());
  });

  it('offers manual path entry when automatic discovery fails', async () => {
    getCodeAnimationExecution.mockResolvedValue(execution(false));
    findCodeAnimationBlender.mockRejectedValue(new Error('Search unavailable'));
    show();
    expect(await screen.findByText(/Could not search for Blender: Search unavailable/)).toBeInTheDocument();
    expect(screen.getByLabelText('Blender executable')).toBeEnabled();
    expect(screen.getByRole('link', { name: 'Download Blender' })).toHaveAttribute('href', 'https://www.blender.org/download/');
  });

  it('offers installation guidance and manual setup on other platforms', async () => {
    getCodeAnimationExecution.mockResolvedValue({ ...execution(false), platform: 'linux' });
    show();
    expect(await screen.findByText(/enter its executable path\./)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Download Blender' })).toHaveAttribute('href', 'https://www.blender.org/download/');
    expect(findCodeAnimationBlender).not.toHaveBeenCalled();
  });

  it('shows a save error beside the setup without losing the entered path', async () => {
    getCodeAnimationExecution.mockResolvedValue(execution(false));
    updateCodeAnimationExecutionTools.mockRejectedValue(new Error('The executable was not found.'));
    show();
    const field = await screen.findByLabelText('Blender executable');
    fireEvent.change(field, { target: { value: blenderPath } });
    fireEvent.click(screen.getByRole('button', { name: 'Save Blender' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('The executable was not found.');
    expect(field).toHaveValue(blenderPath);
    expect(probeCodeAnimationExecution).not.toHaveBeenCalled();
  });

  it('lets the user retry a failed Blender status read inline', async () => {
    getCodeAnimationExecution.mockRejectedValueOnce(new Error('Server unavailable')).mockResolvedValueOnce(execution(false));
    show();
    expect(await screen.findByRole('alert')).toHaveTextContent('Server unavailable');
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByLabelText('Blender executable')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Render 2 cameras' })).toBeDisabled();
  });

  it('keeps every camera deselected when the last checked camera is unchecked', async () => {
    show();
    await findEnabledByRole('button', { name: 'Render 2 cameras' });
    const wide = screen.getByLabelText(/Wide/);
    const booth = screen.getByLabelText(/Booth/);
    expect(wide).toBeChecked();
    expect(booth).toBeChecked();

    fireEvent.click(booth);
    fireEvent.click(wide);

    expect(wide).not.toBeChecked();
    expect(booth).not.toBeChecked();
    expect(screen.getByRole('button', { name: 'Render 0 cameras' })).toBeDisabled();
    expect(screen.getByRole('button', { name: /Render fly-through/ })).toBeDisabled();
    expect(startCatalogPhotorealRender).not.toHaveBeenCalled();

    fireEvent.click(booth);
    expect(booth).toBeChecked();
    expect(wide).not.toBeChecked();
    expect(screen.getByRole('button', { name: 'Render 1 camera' })).toBeEnabled();
  });

  it('renders the picked cameras with the chosen engine and reloads media when the socket says done', async () => {
    const onRendered = vi.fn();
    show({ onRendered });
    expect(await screen.findByRole('link', { name: /Download .blend/ })).toHaveAttribute('href', '/api/catalog/ingredients/plc-example/photoreal/blend');
    fireEvent.click(screen.getByRole('button', { name: 'Cycles final' }));
    fireEvent.click(screen.getByLabelText(/Booth/));
    startCatalogPhotorealRender.mockResolvedValue({ id: 'pr-1', state: 'running', engine: 'cycles', shotIds: ['wide'], startedAt: new Date().toISOString() });
    fireEvent.click(screen.getByRole('button', { name: 'Render 1 camera' }));
    await waitFor(() => expect(startCatalogPhotorealRender).toHaveBeenCalledWith('plc-example', { shotIds: ['wide'], engine: 'cycles', samples: 128 }, { silent: true }));
    expect(await screen.findByRole('button', { name: /Rendering/ })).toBeDisabled();

    await act(async () => handlers.get('catalog:photoreal')({ ingredientId: 'other-place', job: { state: 'done' } }));
    expect(onRendered).not.toHaveBeenCalled();
    await act(async () => handlers.get('catalog:photoreal')({ ingredientId: 'plc-example', job: { id: 'pr-1', state: 'done', engine: 'cycles', shotIds: ['wide'], report: { version: '5.2.3', device: 'GPU', backend: 'METAL' } } }));
    expect(onRendered).toHaveBeenCalledTimes(1);
    expect(screen.getByText(/GPU \(METAL\)/)).toBeInTheDocument();
  });

  // Catches a fly-through sent as stills, in the wrong camera order, or with no way to reach the saved MP4.
  it('renders a fly-through through the cameras in list order and links the MP4 in Media History', async () => {
    show();
    const fly = await findEnabledByRole('button', { name: /Render fly-through \(192 frames\)/ });
    fireEvent.change(screen.getByLabelText('Seconds'), { target: { value: '4' } });
    startCatalogPhotorealRender.mockResolvedValue({ id: 'pr-fly', state: 'running', engine: 'eevee', shotIds: ['wide', 'booth'], flythroughSeconds: 4, startedAt: new Date().toISOString() });
    fireEvent.click(screen.getByRole('button', { name: /Render fly-through \(96 frames\)/ }));
    await waitFor(() => expect(startCatalogPhotorealRender).toHaveBeenCalledWith('plc-example',
      { shotIds: ['wide', 'booth'], engine: 'eevee', samples: 32, flythroughSeconds: 4 }, { silent: true }));
    expect(await screen.findByText(/fly-through, 4s \(96 frames\)/)).toBeInTheDocument();
    await act(async () => handlers.get('catalog:photoreal')({ ingredientId: 'plc-example', job: { id: 'pr-fly', state: 'done', engine: 'eevee', shotIds: ['wide', 'booth'], flythroughSeconds: 4,
      report: { version: '5.2.3', device: 'GPU', backend: 'METAL' }, video: { id: 'upload-abc123', filename: 'upload-abc123.mp4' } } }));
    expect(screen.getByLabelText('Fly-through')).toHaveAttribute('src', '/data/videos/upload-abc123.mp4');
    expect(screen.getByRole('link', { name: 'Open in Media History' })).toHaveAttribute('href', '/media/history?preview=video%3Aupload-abc123');

    // One camera is not a path.
    fireEvent.click(screen.getByLabelText(/Booth/));
    expect(fly).toBeDisabled();
  });

  it('offers inline FFmpeg setup steps when a fly-through cannot start', async () => {
    startCatalogPhotorealRender.mockRejectedValueOnce(Object.assign(new Error('FFmpeg is missing.'), { code: 'FFMPEG_MISSING' }));
    show();
    const fly = screen.getByRole('button', { name: /Render fly-through/ });
    await waitFor(() => expect(fly).toBeEnabled());
    fireEvent.click(fly);
    expect(await screen.findByRole('alert')).toHaveTextContent('Fly-throughs need FFmpeg');
    expect(screen.getByRole('link', { name: 'Open Settings → Software' })).toHaveAttribute('href', '/settings/software');
    expect(screen.queryByText(/brew install/)).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'FFmpeg install options' })).toHaveAttribute('href', 'https://ffmpeg.org/download.html');
  });

  it('opens the built scene in Blender from the tab', async () => {
    openCatalogPhotorealBlend.mockResolvedValue({ opened: true, blenderVersion: '5.2.3' });
    show();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Open in Blender' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'Open in Blender' }));
    await waitFor(() => expect(openCatalogPhotorealBlend).toHaveBeenCalledWith('plc-example', { silent: true }));
  });

  it('warns that an active render will replace the scene before opening it', async () => {
    getCatalogPhotoreal.mockResolvedValue({ job: { id: 'pr-running', state: 'running', engine: 'cycles', shotIds: ['wide'] },
      blendUrl: '/scene.blend', blenderVersion: '5.2.3' });
    show();
    expect(await screen.findByText(/current render will replace this scene/)).toHaveTextContent('File › Save As');
    await waitFor(() => expect(screen.getByRole('button', { name: 'Open in Blender' })).toBeEnabled());
  });

  it('builds and opens a scene without rendering cameras when none exists yet', async () => {
    const files = { blend: '/srv/portos/data/scene.blend', renders: '/srv/portos/data/images' };
    getCatalogPhotoreal.mockResolvedValue({ job: null, blendUrl: null, blenderVersion: '5.2.3', files });
    getCodeAnimationExecution.mockResolvedValue({ ...execution(), containedGpuNotice: 'Contained mode has no GPU.' });
    let finishOpen;
    openCatalogPhotorealBlend.mockImplementation(() => new Promise((resolve) => { finishOpen = resolve; }));
    show();
    expect(await screen.findByText(files.blend)).toBeInTheDocument();
    expect(screen.getByText(files.renders)).toBeInTheDocument();
    const open = screen.getByRole('button', { name: 'Open in Blender' });
    await waitFor(() => expect(open).toBeEnabled());
    expect(screen.getByText(/without rendering cameras/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Render 2 cameras' })).toBeDisabled();
    fireEvent.click(open);
    await waitFor(() => expect(finishOpen).toBeTypeOf('function'));
    expect(screen.getByRole('button', { name: 'Building scene…' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Render 2 cameras' })).toBeDisabled();
    await act(async () => finishOpen({ opened: true, blenderVersion: '5.2.3', blendUrl: '/scene.blend' }));
    expect(screen.getByRole('link', { name: 'Download .blend' })).toHaveAttribute('href', '/scene.blend');
    expect(startCatalogPhotorealRender).not.toHaveBeenCalled();
    const [copyBlend, copyRenders] = screen.getAllByRole('button', { name: 'Copy' });
    expect(copyBlend).toHaveClass('border', 'min-h-11');
    expect(copyRenders).toHaveClass('border', 'min-h-11');
    fireEvent.click(copyBlend);
    expect(copyToClipboard).toHaveBeenCalledWith(files.blend, 'Path copied');
  });

  it('keeps a failed scene build visible with setup and retry actions', async () => {
    getCatalogPhotoreal.mockResolvedValue({ job: null, blendUrl: null, blenderVersion: '5.2.3' });
    openCatalogPhotorealBlend.mockRejectedValueOnce(Object.assign(new Error('Blender exited with code 1.'), { code: 'PHOTOREAL_BUILD_FAILED' }))
      .mockResolvedValueOnce({ opened: true, blendUrl: '/scene.blend' });
    show();
    const open = screen.getByRole('button', { name: 'Open in Blender' });
    await waitFor(() => expect(open).toBeEnabled());
    fireEvent.click(open);
    expect(await screen.findByRole('alert')).toHaveTextContent('Blender exited with code 1.');
    expect(screen.getByText(/Review the saved Greybox and try again/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Review Greybox' })).toHaveAttribute('href', '/environments/plc-example/greybox');
    fireEvent.click(screen.getByRole('button', { name: 'Check Blender setup' }));
    expect(await screen.findByLabelText('Blender executable')).toHaveValue(blenderPath);
    fireEvent.click(screen.getByRole('button', { name: 'Try building scene again' }));
    expect(await screen.findByRole('link', { name: 'Download .blend' })).toHaveAttribute('href', '/scene.blend');
    expect(screen.queryByRole('button', { name: 'Try building scene again' })).not.toBeInTheDocument();
    expect(openCatalogPhotorealBlend).toHaveBeenCalledTimes(2);
  });

  it('waits for a Look save before building the scene or rendering cameras', async () => {
    getCatalogPhotoreal.mockResolvedValue({ job: null, blendUrl: null, blenderVersion: '5.2.3' });
    const look = { materials: [], lights: [], atmosphere: { haze: 0, exposure: 0, sun: false } };
    draftCatalogPhotorealLook.mockResolvedValue({ look, providerId: 'p1', sentPrompt: 'composed', promptAdditions: [] });
    let finishSave;
    saveCatalogPhotorealLook.mockImplementation(() => new Promise((resolve) => { finishSave = resolve; }));
    show();
    fireEvent.change(await screen.findByLabelText('Describe the look'), { target: { value: 'warm light' } });
    fireEvent.click(await findEnabledByRole('button', { name: 'Dress with AI' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Apply look' }));
    await waitFor(() => expect(finishSave).toBeTypeOf('function'));
    expect(screen.getByRole('button', { name: 'Open in Blender' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Render 2 cameras' })).toBeDisabled();
    expect(screen.getByRole('button', { name: /Render fly-through/ })).toBeDisabled();
    expect(screen.getByText(/Wait for the current changes to finish/)).toBeInTheDocument();
    expect(openCatalogPhotorealBlend).not.toHaveBeenCalled();
    await act(async () => finishSave({ ...record, payload: { ...record.payload, photoreal: look } }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Open in Blender' })).toBeEnabled());
    expect(screen.getByRole('button', { name: 'Render 2 cameras' })).toBeEnabled();
    expect(screen.getByRole('button', { name: /Render fly-through/ })).toBeEnabled();
  });

  it('prevents applying a Look while building and explains which saved scene opens', async () => {
    getCatalogPhotoreal.mockResolvedValue({ job: null, blendUrl: null, blenderVersion: '5.2.3' });
    const look = { materials: [], lights: [], atmosphere: { haze: 0, exposure: 0, sun: false } };
    draftCatalogPhotorealLook.mockResolvedValue({ look, providerId: 'p1', sentPrompt: 'composed', promptAdditions: [] });
    let finishOpen;
    openCatalogPhotorealBlend.mockImplementation(() => new Promise((resolve) => { finishOpen = resolve; }));
    show();
    fireEvent.change(await screen.findByLabelText('Describe the look'), { target: { value: 'warm light' } });
    fireEvent.click(await findEnabledByRole('button', { name: 'Dress with AI' }));
    const apply = await screen.findByRole('button', { name: 'Apply look' });
    const open = screen.getByRole('button', { name: 'Open in Blender' });
    await waitFor(() => expect(open).toBeEnabled());
    expect(screen.getByText(/Later changes appear after the next camera render/)).toBeInTheDocument();
    fireEvent.click(open);
    await waitFor(() => expect(finishOpen).toBeTypeOf('function'));
    expect(apply).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Use as photo plate' })).toBeDisabled();
    expect(saveCatalogPhotorealLook).not.toHaveBeenCalled();
    await act(async () => finishOpen({ opened: true, blendUrl: '/scene.blend' }));
    await waitFor(() => expect(apply).toBeEnabled());
  });

  it('can open the saved greybox before any cameras have been added', async () => {
    getCatalogPhotoreal.mockResolvedValue({ job: null, blendUrl: null, blenderVersion: '5.2.3' });
    show({ record: { ...record, payload: { greybox: { ...greybox, shots: [] } } } });
    expect(await screen.findByText('Save a camera on the Greybox tab to render it here.')).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Open in Blender' })).toBeEnabled());
  });

  it('refreshes the scene link when another tab builds this place', async () => {
    getCatalogPhotoreal.mockResolvedValueOnce({ job: null, blendUrl: null, blenderVersion: '5.2.3' })
      .mockResolvedValue({ job: null, blendUrl: '/scene.blend', blenderVersion: '5.2.3' });
    show();
    expect(await screen.findByText(/without rendering cameras/)).toBeInTheDocument();
    await act(async () => handlers.get('catalog:photoreal-scene')({ ingredientId: 'another-place' }));
    expect(getCatalogPhotoreal).toHaveBeenCalledTimes(1);
    await act(async () => handlers.get('catalog:photoreal-scene')({ ingredientId: 'plc-example' }));
    expect(await screen.findByRole('link', { name: 'Download .blend' })).toHaveAttribute('href', '/scene.blend');
  });

  it('shows an in-flight scene build after opening the page and enables actions when it finishes', async () => {
    getCatalogPhotoreal.mockResolvedValueOnce({ job: null, blendUrl: null, blenderVersion: '5.2.3', sceneBuilding: true })
      .mockResolvedValue({ job: null, blendUrl: '/scene.blend', blenderVersion: '5.2.3', sceneBuilding: false });
    show();
    expect(await screen.findByText(/A Blender scene is being built/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Building scene…' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Render 2 cameras' })).toBeDisabled();
    expect(screen.getByRole('button', { name: /Render fly-through/ })).toBeDisabled();
    await act(async () => handlers.get('catalog:photoreal-scene')({ ingredientId: 'plc-example' }));
    expect(await screen.findByRole('link', { name: 'Download .blend' })).toHaveAttribute('href', '/scene.blend');
    await waitFor(() => expect(screen.getByRole('button', { name: 'Open in Blender' })).toBeEnabled());
    expect(screen.getByRole('button', { name: 'Render 2 cameras' })).toBeEnabled();
  });

  it('ignores an older status response after a scene refresh', async () => {
    let finishInitial;
    getCatalogPhotoreal.mockImplementationOnce(() => new Promise((resolve) => { finishInitial = resolve; }))
      .mockResolvedValue({ job: null, blendUrl: '/scene.blend', blenderVersion: '5.2.3', sceneBuilding: false });
    show();
    await waitFor(() => expect(finishInitial).toBeTypeOf('function'));
    await act(async () => handlers.get('catalog:photoreal-scene')({ ingredientId: 'plc-example' }));
    expect(await screen.findByRole('link', { name: 'Download .blend' })).toHaveAttribute('href', '/scene.blend');
    await act(async () => finishInitial({ job: null, blendUrl: null, blenderVersion: '5.2.3', sceneBuilding: true }));
    expect(screen.getByRole('link', { name: 'Download .blend' })).toHaveAttribute('href', '/scene.blend');
    expect(screen.queryByRole('button', { name: 'Building scene…' })).not.toBeInTheDocument();
  });

  it.each([
    { label: 'building', sceneBuilding: true, blendUrl: null },
    { label: 'idle', sceneBuilding: false, blendUrl: '/old-scene.blend' },
  ])('keeps a retry available when an old $label status arrives after a failed refresh', async (stale) => {
    let finishInitial;
    getCatalogPhotoreal.mockImplementationOnce(() => new Promise((resolve) => { finishInitial = resolve; }))
      .mockRejectedValueOnce(new Error('Network unavailable'))
      .mockResolvedValueOnce({ job: null, blendUrl: '/scene.blend', blenderVersion: '5.2.3', sceneBuilding: false });
    show();
    await waitFor(() => expect(finishInitial).toBeTypeOf('function'));
    await act(async () => handlers.get('catalog:photoreal-scene')({ ingredientId: 'plc-example' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not refresh the scene status');
    expect(screen.getByRole('button', { name: 'Open in Blender' })).toBeDisabled();
    await act(async () => finishInitial({ job: null, blenderVersion: '5.2.3', ...stale }));
    expect(screen.getByRole('button', { name: 'Render 2 cameras' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Retry status' })).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: 'Retry status' }));
    expect(await screen.findByRole('link', { name: 'Download .blend' })).toHaveAttribute('href', '/scene.blend');
    await waitFor(() => expect(screen.getByRole('button', { name: 'Open in Blender' })).toBeEnabled());
    expect(screen.queryByRole('button', { name: 'Retry status' })).not.toBeInTheDocument();
  });

  it('offers a retry when the scene status cannot be loaded', async () => {
    getCatalogPhotoreal.mockRejectedValueOnce(new Error('Network unavailable'))
      .mockResolvedValueOnce({ job: null, blendUrl: '/scene.blend', blenderVersion: '5.2.3', sceneBuilding: false });
    show();
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not refresh the scene status');
    expect(screen.getByRole('button', { name: 'Open in Blender' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Retry status' }));
    expect(await screen.findByRole('link', { name: 'Download .blend' })).toHaveAttribute('href', '/scene.blend');
    await waitFor(() => expect(screen.getByRole('button', { name: 'Open in Blender' })).toBeEnabled());
  });

  it('times out a stalled refresh and offers a retry', async () => {
    getCatalogPhotoreal.mockResolvedValueOnce({ job: null, blendUrl: '/scene.blend', blenderVersion: '5.2.3', sceneBuilding: false })
      .mockImplementationOnce(() => new Promise(() => {}))
      .mockResolvedValueOnce({ job: null, blendUrl: '/scene.blend', blenderVersion: '5.2.3', sceneBuilding: false });
    show();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Open in Blender' })).toBeEnabled());
    vi.useFakeTimers();
    try {
      act(() => { handlers.get('catalog:photoreal-scene')({ ingredientId: 'plc-example' }); });
      expect(screen.getByText('Checking scene status…')).toBeInTheDocument();
      await act(async () => { vi.advanceTimersByTime(15_000); });
      expect(screen.getByRole('alert')).toHaveTextContent('Could not refresh the scene status');
      expect(screen.getByRole('button', { name: 'Open in Blender' })).toBeDisabled();
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Retry status' })); });
      expect(screen.getByRole('button', { name: 'Open in Blender' })).toBeEnabled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps a newer running-render frame when a reconnect status arrives late', async () => {
    let finishReconnect;
    getCatalogPhotoreal.mockResolvedValueOnce({ job: null, blendUrl: '/scene.blend', blenderVersion: '5.2.3', sceneBuilding: false })
      .mockImplementationOnce(() => new Promise((resolve) => { finishReconnect = resolve; }));
    show();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Open in Blender' })).toBeEnabled());
    act(() => { handlers.get('connect')(); });
    await waitFor(() => expect(finishReconnect).toBeTypeOf('function'));
    await act(async () => handlers.get('catalog:photoreal')({ ingredientId: 'plc-example', job: {
      id: 'pr-running', state: 'running', engine: 'cycles', shotIds: ['wide'], startedAt: new Date().toISOString(),
    } }));
    await act(async () => finishReconnect({ job: null, blendUrl: '/scene.blend', blenderVersion: '5.2.3', sceneBuilding: false }));
    expect(screen.getByText(/current render will replace this scene/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Rendering…' })).toBeDisabled();
  });

  it('reconciles a missed render failure when a scene event interrupts reconnect', async () => {
    const running = { id: 'pr-old', state: 'running', engine: 'cycles', shotIds: ['wide'], startedAt: new Date().toISOString() };
    const failed = { ...running, state: 'failed', error: 'Render stopped.' };
    let finishReconnect;
    getCatalogPhotoreal.mockResolvedValueOnce({ job: running, blendUrl: null, blenderVersion: '5.2.3', sceneBuilding: false })
      .mockImplementationOnce(() => new Promise((resolve) => { finishReconnect = resolve; }))
      .mockResolvedValueOnce({ job: failed, blendUrl: null, blenderVersion: '5.2.3', sceneBuilding: true })
      .mockResolvedValue({ job: failed, blendUrl: '/scene.blend', blenderVersion: '5.2.3', sceneBuilding: false });
    show();
    expect(await screen.findByRole('button', { name: 'Rendering…' })).toBeDisabled();
    act(() => { handlers.get('connect')(); });
    await waitFor(() => expect(finishReconnect).toBeTypeOf('function'));
    await act(async () => handlers.get('catalog:photoreal-scene')({ ingredientId: 'plc-example' }));
    expect(await screen.findByText('Render stopped.')).toBeInTheDocument();
    expect((await import('../ui/Toast')).default.error).toHaveBeenCalledWith('Blender render failed: Render stopped.');
    await act(async () => finishReconnect({ job: running, blendUrl: null, blenderVersion: '5.2.3', sceneBuilding: false }));
    expect(screen.getByText('Render stopped.')).toBeInTheDocument();
    await act(async () => handlers.get('catalog:photoreal-scene')({ ingredientId: 'plc-example' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Render 2 cameras' })).toBeEnabled());
  });

  it.each(['done', 'failed'])('settles a missed %s render while keeping a newer render visible', async (state) => {
    const oldRunning = { id: 'pr-old', state: 'running', engine: 'cycles', shotIds: ['wide'], startedAt: new Date().toISOString() };
    const oldDone = { ...oldRunning, state, ...(state === 'failed' ? { error: 'Render failed.' } : {}) };
    const newRunning = { ...oldRunning, id: 'pr-new' };
    let finishReconnect;
    getCatalogPhotoreal.mockResolvedValueOnce({ job: oldRunning, blendUrl: '/scene.blend', blenderVersion: '5.2.3', sceneBuilding: false })
      .mockImplementationOnce(() => new Promise((resolve) => { finishReconnect = resolve; }))
      .mockResolvedValue({ job: newRunning, blendUrl: '/scene.blend', blenderVersion: '5.2.3', sceneBuilding: false });
    const onRendered = vi.fn();
    show({ onRendered });
    expect(await screen.findByRole('button', { name: 'Rendering…' })).toBeDisabled();
    act(() => { handlers.get('connect')(); });
    await waitFor(() => expect(finishReconnect).toBeTypeOf('function'));
    await act(async () => handlers.get('catalog:photoreal')({ ingredientId: 'plc-example', job: newRunning }));
    await act(async () => finishReconnect({ job: oldDone, blendUrl: '/scene.blend', blenderVersion: '5.2.3', sceneBuilding: false }));
    if (state === 'done') await waitFor(() => expect(onRendered).toHaveBeenCalledOnce());
    else expect((await import('../ui/Toast')).default.error).toHaveBeenCalledWith('Blender render failed: Render failed.');
    expect(screen.getByRole('button', { name: 'Rendering…' })).toBeDisabled();
    expect(screen.getByText(/current render will replace this scene/)).toBeInTheDocument();
  });

  it('lets 10-19 seconds and multi-digit samples be typed, clamping only on blur or render', async () => {
    show();
    const seconds = await screen.findByLabelText('Seconds');
    fireEvent.change(seconds, { target: { value: '1' } });
    fireEvent.change(seconds, { target: { value: '15' } });
    expect(seconds).toHaveValue(15);
    expect(screen.getByRole('button', { name: /Render fly-through \(360 frames\)/ })).toBeInTheDocument();

    // Emptied then left: restores an in-range value.
    fireEvent.change(seconds, { target: { value: '' } });
    fireEvent.blur(seconds);
    expect(seconds).toHaveValue(2);

    const samples = screen.getByLabelText('Samples');
    fireEvent.change(samples, { target: { value: '' } });
    fireEvent.change(samples, { target: { value: '64' } });
    expect(samples).toHaveValue(64);

    // Out-of-range text still in the field is clamped when the render starts.
    startCatalogPhotorealRender.mockResolvedValue({ id: 'pr-c', state: 'running', engine: 'eevee', shotIds: ['wide', 'booth'], startedAt: new Date().toISOString() });
    fireEvent.change(seconds, { target: { value: '9999' } });
    fireEvent.click(await findEnabledByRole('button', { name: /Render fly-through/ }));
    await waitFor(() => expect(startCatalogPhotorealRender).toHaveBeenCalled());
    const body = startCatalogPhotorealRender.mock.calls[0][1];
    expect(body.samples).toBe(64);
    expect(body.flythroughSeconds).toBeLessThan(9999);
  });

  it('keeps renders disabled during cancellation and recovers from the HTTP response without a socket', async () => {
    const running = { id: 'pr-cancel', state: 'running', engine: 'cycles', shotIds: ['wide'], startedAt: new Date().toISOString() };
    const onRendered = vi.fn();
    getCatalogPhotoreal.mockResolvedValue({ job: running, blendUrl: '/scene.blend' });
    let finishCancel;
    cancelCatalogPhotorealRender.mockImplementation(() => new Promise((resolve) => { finishCancel = resolve; }));
    show({ onRendered });
    const cancel = await findEnabledByRole('button', { name: 'Cancel render' });
    fireEvent.click(cancel);
    expect(cancelCatalogPhotorealRender).toHaveBeenCalledWith('plc-example', running.id, { silent: true });
    expect(screen.getByRole('button', { name: 'Canceling render…' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Rendering…' })).toBeDisabled();
    expect(screen.getByRole('button', { name: /Render fly-through/ })).toBeDisabled();

    await act(async () => finishCancel({ ...running, state: 'canceled' }));
    expect(screen.getByText('Render canceled.')).toHaveAttribute('role', 'status');
    expect(screen.getByRole('button', { name: 'Render 2 cameras' })).toBeEnabled();
    expect(screen.getByRole('button', { name: /Render fly-through/ })).toBeEnabled();
    expect(onRendered).not.toHaveBeenCalled();
  });

  it('offers cancellation when the scene no longer has saved cameras', async () => {
    const running = { id: 'pr-cancel', state: 'running', engine: 'cycles', shotIds: ['wide'], startedAt: new Date().toISOString() };
    getCatalogPhotoreal.mockResolvedValue({ job: running, blendUrl: null });
    cancelCatalogPhotorealRender.mockResolvedValue({ ...running, state: 'canceled' });
    show({ record: { ...record, payload: { greybox: { ...greybox, shots: [] } } } });
    expect(screen.getByText(/Save a camera/)).toBeInTheDocument();
    fireEvent.click(await findEnabledByRole('button', { name: 'Cancel render' }));
    expect(await screen.findByText('Render canceled.')).toBeInTheDocument();
  });

  it('preserves a newer running socket job when the canceled job response arrives late', async () => {
    const running = { id: 'pr-cancel', state: 'running', engine: 'cycles', shotIds: ['wide'], startedAt: new Date().toISOString() };
    getCatalogPhotoreal.mockResolvedValue({ job: running, blendUrl: '/scene.blend' });
    let finishCancel;
    cancelCatalogPhotorealRender.mockImplementation(() => new Promise((resolve) => { finishCancel = resolve; }));
    show();
    fireEvent.click(await findEnabledByRole('button', { name: 'Cancel render' }));
    await act(async () => handlers.get('catalog:photoreal')({ ingredientId: record.id, job: { ...running, state: 'canceled' } }));
    expect(screen.getByRole('button', { name: 'Render 2 cameras' })).toBeEnabled();
    await act(async () => handlers.get('catalog:photoreal')({ ingredientId: record.id, job: { ...running, id: 'pr-new' } }));
    await act(async () => finishCancel({ ...running, state: 'canceled' }));
    expect(screen.getByRole('button', { name: 'Rendering…' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Cancel render' })).toBeEnabled();
  });

  it('keeps a finish frame that arrives before the start response', async () => {
    const onRendered = vi.fn();
    show({ onRendered });
    await screen.findByRole('link', { name: /Download .blend/ });
    let respond;
    startCatalogPhotorealRender.mockImplementation(() => new Promise((resolve) => { respond = resolve; }));
    fireEvent.click(screen.getByRole('button', { name: 'Render 2 cameras' }));
    await waitFor(() => expect(respond).toBeTypeOf('function'));
    // Same batch: React may commit both together.
    await act(async () => {
      handlers.get('catalog:photoreal')({ ingredientId: 'plc-example', job: { id: 'pr-9', state: 'done', engine: 'eevee', shotIds: ['wide', 'booth'], report: { version: '5.2.3', device: 'GPU', backend: 'METAL' } } });
      respond({ id: 'pr-9', state: 'running', engine: 'eevee', shotIds: ['wide', 'booth'], startedAt: new Date().toISOString() });
    });
    expect(onRendered).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: 'Render 2 cameras' })).toBeEnabled();
  });

  it('finishes a render still running from an earlier visit to the tab', async () => {
    const onRendered = vi.fn();
    getCatalogPhotoreal.mockResolvedValueOnce({ job: { id: 'pr-5', state: 'running', engine: 'cycles', shotIds: ['wide'], startedAt: new Date().toISOString() }, blendUrl: null, blenderVersion: '5.2.3' });
    show({ onRendered });
    expect(await screen.findByRole('button', { name: /Rendering/ })).toBeDisabled();
    await act(async () => handlers.get('catalog:photoreal')({ ingredientId: 'plc-example', job: { id: 'pr-5', state: 'done', engine: 'cycles', shotIds: ['wide'], report: { version: '5.2.3', device: 'GPU', backend: 'METAL' } } }));
    expect(onRendered).toHaveBeenCalledTimes(1);
  });

  it('acts on a finish frame that lands before the status read on reopen', async () => {
    const onRendered = vi.fn();
    let answer;
    getCatalogPhotoreal.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }));
    show({ onRendered });
    await act(async () => handlers.get('catalog:photoreal')({ ingredientId: 'plc-example', job: { id: 'pr-6', state: 'failed', error: 'Out of memory', engine: 'cycles', shotIds: ['wide'] } }));
    await act(async () => answer({ job: { id: 'pr-6', state: 'running', engine: 'cycles', shotIds: ['wide'], startedAt: new Date().toISOString() }, blendUrl: null, blenderVersion: '5.2.3' }));
    expect((await import('../ui/Toast')).default.error).toHaveBeenCalledWith('Blender render failed: Out of memory');
    expect(screen.getByRole('alert')).toHaveTextContent('Out of memory');
    await act(async () => handlers.get('catalog:photoreal')({ ingredientId: 'plc-example', job: { id: 'pr-6', state: 'failed', error: 'Out of memory' } }));
    expect((await import('../ui/Toast')).default.error).toHaveBeenCalledTimes(1);
  });

  it('settles a render whose finish frame was missed while the socket was down', async () => {
    const onRendered = vi.fn();
    getCatalogPhotoreal.mockResolvedValueOnce({ job: { id: 'pr-7', state: 'running', engine: 'cycles', shotIds: ['wide'], startedAt: new Date().toISOString() }, blendUrl: null, blenderVersion: '5.2.3' });
    show({ onRendered });
    expect(await screen.findByRole('button', { name: /Rendering/ })).toBeDisabled();
    getCatalogPhotoreal.mockResolvedValue({ job: { id: 'pr-7', state: 'done', engine: 'cycles', shotIds: ['wide'], report: { version: '5.2.3', device: 'GPU', backend: 'METAL' } }, blendUrl: '/api/catalog/ingredients/plc-example/photoreal/blend', blenderVersion: '5.2.3' });
    await act(async () => handlers.get('connect')());
    expect(onRendered).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: 'Render 2 cameras' })).toBeEnabled();
    expect(screen.getByRole('link', { name: /Download .blend/ })).toBeInTheDocument();
  });

  it('sets the newest render as the camera photo plate on the saved greybox', async () => {
    const onSaved = vi.fn();
    saveCatalogGreybox.mockResolvedValue({ id: 'plc-example', payload: {} });
    show({ onSaved });
    fireEvent.click(await findEnabledByRole('button', { name: 'Use as photo plate' }));
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    const [, saved] = saveCatalogGreybox.mock.calls[0];
    expect(saved.shots.find((s) => s.id === 'wide')).toMatchObject({ plate: 'wide-render.png' });
    expect(saved.shots.find((s) => s.id === 'booth').plate).toBeUndefined();
  });

  it('drafts a look with AI as a preview and saves it only on Apply', async () => {
    const onSaved = vi.fn();
    const look = { materials: [{ id: 'maple', part: 'floor', preset: 'wood-floor', color: '#c89a5a', wear: 0.3, emission: 0 }], lights: [{ id: 'panel', type: 'area' }], atmosphere: { haze: 0.2, exposure: 0, sun: false } };
    draftCatalogPhotorealLook.mockResolvedValue({ look, edited: false, providerId: 'p1', model: 'm1', sentPrompt: 'composed', promptAdditions: [] });
    saveCatalogPhotorealLook.mockResolvedValue({ id: 'plc-example', payload: { photoreal: look } });
    show({ onSaved });
    fireEvent.change(await screen.findByLabelText('Describe the look'), { target: { value: 'waxed maple floor, light haze' } });
    fireEvent.click(await findEnabledByRole('button', { name: 'Dress with AI' }));
    await waitFor(() => expect(draftCatalogPhotorealLook).toHaveBeenCalledWith('plc-example', expect.objectContaining({ instruction: 'waxed maple floor, light haze', useCurrent: false }), { silent: true }));
    expect(await screen.findByText(/Draft look, not saved yet/)).toBeInTheDocument();
    expect(screen.getByText(/floor: wood-floor, worn/)).toBeInTheDocument();
    expect(saveCatalogPhotorealLook).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Apply look' }));
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(saveCatalogPhotorealLook).toHaveBeenCalledWith('plc-example', { ...look, textures: {} }, { source: 'refine', silent: true });
  });

  // Catches Apply restoring stale texture picks, or racing a texture download's save.
  it('keeps the current texture picks on Apply and holds Apply while a texture downloads', async () => {
    const saved = { materials: [{ id: 'maple', part: 'floor', preset: 'wood-floor', color: '#c89a5a', wear: 0, emission: 0 }], lights: [], atmosphere: { haze: 0, exposure: 0, sun: false }, textures: { 'wood-floor': 'oak_planks' } };
    const drafted = { ...saved, atmosphere: { haze: 0.5, exposure: 0, sun: false }, textures: {} };
    getCatalogPhotorealTextures.mockResolvedValue({ installed: [] });
    searchCatalogPhotorealTextures.mockResolvedValue({ results: [{ id: 'pine_floor', name: 'Pine Floor', thumbnail: 'https://example.com/p.png', installed: false }] });
    let finishInstall;
    installCatalogPhotorealTexture.mockReturnValue(new Promise((resolve) => { finishInstall = resolve; }));
    draftCatalogPhotorealLook.mockResolvedValue({ look: drafted, edited: true, providerId: 'p1', model: 'm1', sentPrompt: 'composed', promptAdditions: [] });
    saveCatalogPhotorealLook.mockResolvedValue({ id: 'plc-example', payload: { photoreal: saved } });
    show({ record: { ...record, payload: { ...record.payload, photoreal: saved } } });

    fireEvent.change(await screen.findByLabelText('What should change?'), { target: { value: 'more haze' } });
    fireEvent.click(await findEnabledByRole('button', { name: 'Draft the change' }));
    expect(await screen.findByText(/Draft look, not saved yet/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /Change/ }));
    fireEvent.click(await screen.findByRole('button', { name: /Pine Floor/ }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Apply look', hidden: true })).toBeDisabled());
    await act(async () => finishInstall({ id: 'pine_floor', name: 'Pine Floor', sizeM: 2 }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Apply look' })).toBeEnabled());

    fireEvent.click(screen.getByRole('button', { name: 'Apply look' }));
    await waitFor(() => expect(saveCatalogPhotorealLook).toHaveBeenLastCalledWith('plc-example',
      expect.objectContaining({ atmosphere: expect.objectContaining({ haze: 0.5 }), textures: { 'wood-floor': 'oak_planks' } }), { source: 'refine', silent: true }));
  });
});
