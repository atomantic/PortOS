import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Routes, Route, useNavigate, useLocation } from '../lib/router/index.js';
import VoiceStudio from './VoiceStudio';
import * as api from '../services/apiVoice';
import { getVoiceDesign, listVoiceDesigns } from '../services/apiCatalog';
vi.mock('../services/apiCatalog', () => ({ getVoiceDesign: vi.fn(), listVoiceDesigns: vi.fn() }));
import { getUniverse } from '../services/apiUniverseBuilder';
import socket from '../services/socket';
vi.mock('../services/socket', () => ({ default: { on: vi.fn(), off: vi.fn(), emit: vi.fn() } }));
vi.mock('../components/voice/studio/sampleAudio', async () => {
  const actual = await vi.importActual('../components/voice/studio/sampleAudio');
  return { ...actual, loadSample: vi.fn() };
});
import { loadSample } from '../components/voice/studio/sampleAudio';
import { NEUTRAL_VOICE } from '../../../server/lib/voice/sampleControls.js';
vi.mock('../services/apiVoice', () => ({
  listStudioVoices: vi.fn(), getStudioVoice: vi.fn(), getVoiceStudioStatus: vi.fn(), setupVoiceStudio: vi.fn(), cancelVoiceStudioSetup: vi.fn(), unloadVoiceStudio: vi.fn(),
  designStudioVoice: vi.fn(), assignStudioVoice: vi.fn(), renameStudioVoice: vi.fn(), renameSampleOutput: vi.fn(),
}));
vi.mock('../services/apiUniverseBuilder', () => ({ listUniverseNames: vi.fn().mockResolvedValue([{ id: 'u1', name: 'Example Universe' }]), getUniverse: vi.fn() }));
vi.mock('../components/ui/Toast');
const profile = { id: 'voice-1', label: 'Example voice', library: true, engine: 'auk', approval: { status: 'approved' },
  sourceAssets: [{ filename: 'reference.wav', transcript: 'Hello there.' }], inference: { seed: 42, instructions: 'Warm alto' } };
function HistoryControls() {
  const navigate = useNavigate();
  const location = useLocation();
  return <><output aria-label="Current URL">{location.pathname}{location.search}</output>
    <button onClick={() => navigate(-1)}>Back</button><button onClick={() => navigate(1)}>Forward</button></>;
}
const open = path => render(<MemoryRouter initialEntries={[path]}><HistoryControls /><Routes>
  <Route path="/voices" element={<VoiceStudio />} /><Route path="/voices/:profileId" element={<VoiceStudio />} />
</Routes></MemoryRouter>);
beforeEach(() => {
  vi.clearAllMocks();
  api.listStudioVoices.mockResolvedValue({ items: [profile], total: 1, nextCursor: null });
  api.getStudioVoice.mockResolvedValue({ profile });
  api.getVoiceStudioStatus.mockResolvedValue({ supported: true, ready: true, state: 'idle' });
  listVoiceDesigns.mockResolvedValue({ items: [], total: 0, nextCursor: null });
  getUniverse.mockResolvedValue({ characters: [{ id: 'c1', name: 'Example Character', speechAccent: 'Warm alto' }] });
});
describe('Voice Studio', () => {
  it('loads a saved direction into the audition without generating audio or assigning it', async () => {
    getVoiceDesign.mockResolvedValue({ id: 'lantern', label: 'Lantern', description: 'Soft, reedy alto.' });
    open('/voices/new?design=lantern');
    expect(await screen.findByLabelText('Voice name')).toHaveValue('Lantern');
    expect(screen.getByLabelText('Timbre & character direction')).toHaveValue('Soft, reedy alto.');
    expect(api.designStudioVoice).not.toHaveBeenCalled();
    expect(api.assignStudioVoice).not.toHaveBeenCalled();
  });
  it('opens a bookmarked audition and assigns only after an explicit action to the linked character', async () => {
    api.assignStudioVoice.mockResolvedValue({ profile: { ...profile, id: 'bound-1', library: false, binding: { universeId: 'u1', characterId: 'c1' } } });
    api.listStudioVoices.mockResolvedValue({ items: [], total: 0, nextCursor: null });
    open('/voices/voice-1?universeId=u1&characterId=c1');
    expect(await screen.findByLabelText('Voice preview')).toHaveAttribute('src', '/data/voice-profiles/voice-1/source/reference.wav');
    expect(api.assignStudioVoice).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(await screen.findByRole('button', { name: 'Use for Example Character' }));
    await waitFor(() => expect(api.assignStudioVoice).toHaveBeenCalledWith('voice-1', { universeId: 'u1', characterId: 'c1', enableInteractive: true }, { silent: true }));
    expect(await screen.findByRole('button', { name: 'Assigned to Example Character' })).toBeDisabled();
  });
  it('generates with explicit controls, navigates to the saved preview, and keeps assignment separate', async () => {
    api.designStudioVoice.mockResolvedValue({ profile });
    open('/voices/new?universeId=u1&characterId=c1');
    const label = await screen.findByLabelText('Voice name');
    expect(label).toHaveValue('Example Character voice');
    fireEvent.change(screen.getByLabelText('Pitch edit: 0 semitones'), { target: { value: '-3' } });
    fireEvent.click(screen.getByRole('button', { name: 'Generate & save preview' }));
    expect(await screen.findByLabelText('Voice preview')).toBeInTheDocument();
    expect(api.designStudioVoice).toHaveBeenCalledWith(expect.objectContaining({ pitchSemitones: -3, instructions: 'Warm alto' }), { silent: true });
    expect(api.assignStudioVoice).not.toHaveBeenCalled();
  });
  it('renames a saved sample voice and its saved output take directly in the studio', async () => {
    const sampleProfile = {
      id: 'sample-1',
      label: 'Microphone take',
      library: true,
      engine: 'sample',
      approval: { status: 'approved' },
      sample: {
        frames: 4800,
        outputs: [{ id: 'out-1', label: 'Adam', frames: 4800, start: 0, end: 4800, settings: { ...NEUTRAL_VOICE } }],
      },
    };
    const renamedProfile = { ...sampleProfile, label: 'Adam' };
    const renamedOutputProfile = {
      ...renamedProfile,
      sample: {
        ...renamedProfile.sample,
        outputs: [{ ...sampleProfile.sample.outputs[0], label: 'Natural take' }],
      },
    };
    loadSample.mockResolvedValue({
      samples: new Float32Array([0.1, 0.2, 0.3, 0.4]),
      baseWav: new ArrayBuffer(16),
    });
    api.listStudioVoices
      .mockResolvedValueOnce({ items: [sampleProfile], total: 1, nextCursor: null })
      .mockResolvedValueOnce({ items: [renamedProfile], total: 1, nextCursor: null })
      .mockResolvedValue({ items: [renamedOutputProfile], total: 1, nextCursor: null });
    api.getStudioVoice.mockResolvedValue({ profile: sampleProfile });
    api.renameStudioVoice.mockResolvedValue({ profile: renamedProfile });
    api.renameSampleOutput.mockResolvedValue({ profile: renamedOutputProfile });

    open('/voices/sample-1');
    const voiceName = await screen.findByLabelText('Voice name');
    expect(voiceName).toHaveValue('Microphone take');

    fireEvent.change(voiceName, { target: { value: 'Adam' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save name' }));
    await waitFor(() => expect(api.renameStudioVoice).toHaveBeenCalledWith('sample-1', 'Adam', { silent: true }));
    await waitFor(() => expect(screen.getByText(/Saving variations under/)).toHaveTextContent('Adam'));

    fireEvent.click(screen.getByRole('button', { name: 'Rename Adam' }));
    const outputInput = screen.getByLabelText('Rename output Adam');
    fireEvent.change(outputInput, { target: { value: 'Natural take' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save name for Adam' }));
    await waitFor(() => expect(api.renameSampleOutput).toHaveBeenCalledWith('sample-1', 'out-1', 'Natural take', { silent: true }));
    expect(await screen.findByText('Natural take')).toBeInTheDocument();
  });
  it('renames a saved AuK library voice from its profile panel', async () => {
    const renamed = { ...profile, label: 'Rocket Raccoon Prime' };
    api.renameStudioVoice.mockResolvedValue({ profile: renamed });
    open('/voices/voice-1');
    const voiceName = await screen.findByLabelText('Voice name');
    expect(voiceName).toHaveValue('Example voice');
    fireEvent.change(voiceName, { target: { value: 'Rocket Raccoon Prime' } });
    fireEvent.keyDown(voiceName, { key: 'Enter' });
    fireEvent.click(screen.getByRole('button', { name: 'Save name' }));
    await waitFor(() => expect(api.renameStudioVoice).toHaveBeenCalledWith('voice-1', 'Rocket Raccoon Prime', { silent: true }));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Save name' })).not.toBeInTheDocument());
  });
  it('keeps a typed library voice name when the voice changes elsewhere or the rename fails', async () => {
    api.renameStudioVoice.mockRejectedValue(new Error('Voice store is busy'));
    open('/voices/voice-1');
    const voiceName = await screen.findByLabelText('Voice name');
    fireEvent.change(voiceName, { target: { value: 'Typed name' } });

    api.getStudioVoice.mockResolvedValue({ profile: { ...profile, label: 'Renamed elsewhere', inference: { ...profile.inference, seed: 7 } } });
    for (const [event, handler] of socket.on.mock.calls) if (event === 'voice-studio:changed') handler();
    expect(await screen.findByText(/^Seed 7 /)).toBeInTheDocument();
    expect(voiceName).toHaveValue('Typed name');

    fireEvent.click(screen.getByRole('button', { name: 'Save name' }));
    expect(await screen.findByText('Voice store is busy')).toHaveAttribute('role', 'alert');
    expect(voiceName).toHaveValue('Typed name');

    fireEvent.change(voiceName, { target: { value: '' } });
    fireEvent.blur(voiceName);
    await waitFor(() => expect(voiceName).toHaveValue('Renamed elsewhere'));
  });
  it('shows a ready runtime without offering setup or repair', async () => {
    open('/voices');
    expect(await screen.findByText(/Ready on this Mac/)).toBeInTheDocument();
    const engine = within(screen.getByRole('region', { name: 'Voice engine' }));
    expect(engine.queryByRole('button', { name: /setup|set up/i })).not.toBeInTheDocument();
  });
  it('never installs or generates on page load and disables generation until setup succeeds', async () => {
    api.getVoiceStudioStatus.mockResolvedValue({ supported: true, ready: false, state: 'idle' });
    open('/voices/new');
    expect(await screen.findByRole('button', { name: 'Set up AuK locally' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Generate & save preview' })).toBeDisabled();
    expect(api.setupVoiceStudio).not.toHaveBeenCalled();
    expect(api.designStudioVoice).not.toHaveBeenCalled();
  });
  it('cancels an active setup and uses the result to enable setup again', async () => {
    api.getVoiceStudioStatus.mockResolvedValue({ supported: true, ready: false, state: 'running', stage: 'Downloading weights' });
    api.cancelVoiceStudioSetup.mockResolvedValue({ supported: true, ready: false, state: 'canceled', stage: 'Setup canceled' });
    open('/voices/new');
    expect(await screen.findByText(/Downloading weights/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel setup' }));
    expect(await screen.findByRole('button', { name: 'Set up AuK locally' })).toBeEnabled();
    expect(within(screen.getByRole('region', { name: 'Voice engine' })).getByRole('status')).toHaveTextContent('Setup canceled');
    expect(api.cancelVoiceStudioSetup).toHaveBeenCalledWith({ silent: true });
    expect(screen.getByRole('button', { name: 'Generate & save preview' })).toBeDisabled();
  });
  it('retries a failed universe read from the character choices alert', async () => {
    const { listUniverseNames } = await import('../services/apiUniverseBuilder');
    listUniverseNames.mockRejectedValueOnce(new Error('Universe store down'));
    open('/voices');
    const retry = await screen.findByRole('button', { name: 'Retry' });
    expect(retry.closest('p')).toHaveTextContent('Unable to load character choices');
    fireEvent.click(retry);
    expect(await screen.findByRole('option', { name: 'Example Universe' })).toBeInTheDocument();
    expect(listUniverseNames).toHaveBeenCalledTimes(2);
  });
  it('shows a stale voice URL as missing instead of silently selecting another voice', async () => {
    api.getStudioVoice.mockRejectedValue(new Error('Not found'));
    open('/voices/deleted');
    expect(await screen.findByRole('alert')).toHaveTextContent('Voice not found');
    expect(screen.queryByLabelText('Voice preview')).not.toBeInTheDocument();
  });
  it('chooses a voice from the docked library, retaining pagination, URL context and history without side effects', async () => {
    const voices = Array.from({ length: 30 }, (_, i) => ({ ...profile, id: `voice-${i}`, label: `Long voice name ${i} with detailed character direction` }));
    api.listStudioVoices.mockResolvedValueOnce({ items: voices, total: 31, nextCursor: 'next-page' })
      .mockResolvedValue({ items: [{ ...profile, id: 'voice-last', label: 'Last voice' }], total: 31, nextCursor: null });
    api.getStudioVoice.mockImplementation(async id => ({ profile: { ...profile, id } }));
    open('/voices/new?universeId=u1&characterId=c1');
    expect(await screen.findByLabelText('Voice name')).toHaveValue('Example Character voice');
    const library = screen.getByRole('region', { name: 'Voice library' });
    expect(await within(library).findAllByRole('link')).toHaveLength(30);
    fireEvent.click(within(library).getByRole('button', { name: 'Load more voices' }));
    const lastVoice = await within(library).findByRole('link', { name: /Last voice/ });
    expect(api.listStudioVoices).toHaveBeenLastCalledWith({ cursor: 'next-page', limit: 30 }, expect.objectContaining({ silent: true }));
    fireEvent.click(lastVoice);
    expect(await screen.findByLabelText('Voice preview')).toHaveAttribute('src', '/data/voice-profiles/voice-last/source/reference.wav');
    expect(screen.getByLabelText('Current URL')).toHaveTextContent('/voices/voice-last?universeId=u1&characterId=c1');
    expect(screen.getByRole('button', { name: 'Use for Example Character' })).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    expect(await screen.findByLabelText('Voice name')).toHaveValue('Example Character voice');
    fireEvent.click(screen.getByRole('button', { name: 'Forward' }));
    expect(await screen.findByLabelText('Voice preview')).toBeInTheDocument();
    expect(within(screen.getByRole('region', { name: 'Voice library' })).getAllByRole('link')).toHaveLength(31);
    expect(api.setupVoiceStudio).not.toHaveBeenCalled();
    expect(api.designStudioVoice).not.toHaveBeenCalled();
    expect(api.assignStudioVoice).not.toHaveBeenCalled();
  });
  it('fills Voice name and Timbre & character direction from the inline saved direction selector with pagination and search', async () => {
    listVoiceDesigns.mockImplementation(async ({ q, cursor }) => {
      if (q === 'vintage') {
        return {
          items: [{ id: 'vintage', label: 'Vintage Radio Host', description: 'Warm mid-Atlantic announcer.' }],
          total: 1,
          nextCursor: null,
        };
      }
      if (cursor === 2) {
        return {
          items: [{ id: 'older', label: 'Older Harbor Pilot', description: 'Weathered baritone, steady pace.' }],
          total: 3,
          nextCursor: null,
        };
      }
      return {
        items: [
          { id: 'noir', label: 'Gritty Noir Detective', description: 'Low gravel baritone, unhurried cadence.' },
          { id: 'ai', label: 'Calm Orbital AI', description: 'Measured neutral alto, crisp consonants.' },
        ],
        total: 3,
        nextCursor: 2,
      };
    });
    open('/voices/new');
    const select = await screen.findByLabelText('Load saved direction');
    await screen.findByRole('option', { name: 'Gritty Noir Detective' });

    // Load page 2 so older designs become selectable
    fireEvent.click(await screen.findByRole('button', { name: 'Load more directions' }));
    await screen.findByRole('option', { name: 'Older Harbor Pilot' });
    fireEvent.change(select, { target: { value: 'older' } });
    expect(screen.getByLabelText('Voice name')).toHaveValue('Older Harbor Pilot');
    expect(screen.getByLabelText('Timbre & character direction')).toHaveValue('Weathered baritone, steady pace.');

    // Search for an older design directly
    fireEvent.change(screen.getByLabelText('Search saved directions'), { target: { value: 'vintage' } });
    await screen.findByRole('option', { name: 'Vintage Radio Host' });
    fireEvent.change(select, { target: { value: 'vintage' } });
    expect(screen.getByLabelText('Voice name')).toHaveValue('Vintage Radio Host');
    expect(screen.getByLabelText('Timbre & character direction')).toHaveValue('Warm mid-Atlantic announcer.');
  });
  it('preserves an already-loaded sample and unsaved edits with Retry on a transient detail refresh failure', async () => {
    const sampleProfile = {
      id: 'sample-1',
      label: 'River Sample',
      library: true,
      engine: 'sample',
      approval: { status: 'approved' },
      sample: {
        outputs: [{ id: 'out-1', label: 'Take 1', start: 0, end: 4, settings: { ...NEUTRAL_VOICE } }],
      },
    };
    loadSample.mockResolvedValue({
      samples: new Float32Array([0.1, 0.2, 0.3, 0.4]),
      baseWav: new ArrayBuffer(16),
    });
    api.getStudioVoice
      .mockResolvedValueOnce({ profile: sampleProfile })
      .mockRejectedValueOnce(new Error('Transient refresh failure'))
      .mockResolvedValueOnce({ profile: sampleProfile });

    open('/voices/sample-1');
    const takeName = await screen.findByLabelText('Output name');
    fireEvent.change(takeName, { target: { value: 'Unsaved warm cut' } });
    expect(takeName).toHaveValue('Unsaved warm cut');

    // Simulate a background socket invalidation triggering a failing detail refresh
    const voiceChangedHandlers = socket.on.mock.calls
      .filter(([event]) => event === 'voice-studio:changed')
      .map(([, handler]) => handler);
    for (const handler of voiceChangedHandlers) handler();

    const alert = await screen.findByText(/Couldn’t refresh this voice\. Your open edit is still available\./);
    expect(alert).toBeInTheDocument();
    expect(screen.queryByText(/Voice not found or unavailable/)).not.toBeInTheDocument();
    expect(screen.getByLabelText('Output name')).toHaveValue('Unsaved warm cut');

    // Retry clears the warning and keeps the unsaved edit intact
    fireEvent.click(within(alert).getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(screen.queryByText(/Couldn’t refresh this voice/)).not.toBeInTheDocument());
    expect(screen.getByLabelText('Output name')).toHaveValue('Unsaved warm cut');
  });
  it('keeps DockWorkspace mounted and header actions stable across sample editor, non-sample voice, and design voice', async () => {
    open('/voices');
    const dock = await screen.findByRole('region', { name: 'Voice Studio workspace' });
    expect(await screen.findByText('Start with a voice')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('link', { name: 'Design & cast' }));
    expect(await screen.findByLabelText('Load saved direction')).toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'Voice Studio workspace' })).toBe(dock);
    const library = screen.getByRole('region', { name: 'Voice library' });
    fireEvent.click(await within(library).findByRole('link', { name: /Example voice/ }));
    expect(await screen.findByLabelText('Voice preview')).toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'Voice Studio workspace' })).toBe(dock);
    expect(screen.getByRole('button', { name: 'Voice Studio layout' })).toBeInTheDocument();
  });
  it.each(['loading', 'empty', 'error'])('keeps an audition accessible with a %s library', async state => {
    if (state === 'loading') api.listStudioVoices.mockReturnValue(new Promise(() => {}));
    if (state === 'empty') api.listStudioVoices.mockResolvedValue({ items: [], total: 0, nextCursor: null });
    if (state === 'error') api.listStudioVoices.mockRejectedValue(new Error('Library unavailable'));
    open('/voices/voice-1');
    expect(await screen.findByLabelText('Voice preview')).toBeInTheDocument();
    const library = within(screen.getByRole('region', { name: 'Voice library' }));
    if (state === 'loading') expect(library.getByText('Loading voice library…')).toBeInTheDocument();
    if (state === 'empty') expect(library.getByText(/No voices yet/)).toBeInTheDocument();
    if (state === 'error') expect(await library.findByRole('button', { name: 'Retry loading' })).toBeEnabled();
  });

});
