import { useState } from 'react';
import { act, fireEvent, render as rtlRender, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from '../../lib/router/index.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import toast from '../ui/Toast';
import CommissionConfigForm from './CommissionConfigForm.jsx';
import { dailySketchSetForm, patchFormState, toForm, toPayload, validateForm } from './commissionForm.js';

const api = vi.hoisted(() => ({
  listMusicEngines: vi.fn(), getProviders: vi.fn(), getSketchWriter: vi.fn(), getSettings: vi.fn(),
  listImageModels: vi.fn(), listVideoModels: vi.fn(), getVideoGenModelContext: vi.fn(),
  getMoodBoard: vi.fn(), listUniverseNames: vi.fn(), listUniverseStyles: vi.fn(), listMoodBoardNames: vi.fn(), getCommissionMusicMood: vi.fn(),
  getProviderCatalog: vi.fn(),
  getCatalogIngredientCards: vi.fn(), listCatalogIngredients: vi.fn(),
}));
vi.mock('../ui/Toast');
vi.mock('../../services/apiCatalogTypes.js', () => ({ listCatalogTypes: vi.fn(async () => ({ types: [] })) }));
vi.mock('../../services/apiCatalog.js', () => ({
  getCatalogIngredientCards: api.getCatalogIngredientCards,
  listCatalogIngredients: api.listCatalogIngredients,
  listCatalogIngredientsForRef: vi.fn(async () => []),
}));
vi.mock('../../services/apiMusic.js', () => ({ listMusicEngines: api.listMusicEngines }));
vi.mock('../../services/apiCreativeCommission.js', () => ({
  getSketchWriter: api.getSketchWriter, getCommissionMusicMood: api.getCommissionMusicMood,
}));
vi.mock('../../services/apiProviders.js', () => ({ getProviders: api.getProviders, getProviderCatalog: api.getProviderCatalog }));
vi.mock('../../services/apiSystem.js', () => ({ getSettings: api.getSettings }));
vi.mock('../../services/apiImageVideo.js', () => ({
  listImageModels: api.listImageModels,
  listVideoModels: api.listVideoModels,
  getVideoGenModelContext: api.getVideoGenModelContext,
}));
vi.mock('../../services/apiUniverseBuilder.js', () => ({
  listUniverseNames: api.listUniverseNames,
  listUniverseStyles: api.listUniverseStyles,
}));
vi.mock('../../services/apiMoodBoard.js', () => ({ listMoodBoardNames: api.listMoodBoardNames, getMoodBoard: api.getMoodBoard }));
vi.mock('../../services/apiLocalLlm', () => ({ getToolUseModels: vi.fn(async () => ({ providers: [] })) }));


// The style-source picker links to universe / mood-board pages.
const render = (ui) => rtlRender(<MemoryRouter>{ui}</MemoryRouter>);

function Harness({ assignment, musicTaste, targetAbility = 'music', generation = { lengthSeconds: 20 }, onSave = () => {} } = {}) {
  const [form, setForm] = useState(toForm({
    assignment,
    targetAbility,
    brief: { intent: 'original ambient track', musicTaste: musicTaste === null ? null : { source: 'digital-twin', ...musicTaste } },
    generation,
  }));
  return (
    <>
    <output data-testid="assignment">{JSON.stringify(form.assignment)}</output>
    <output data-testid="music-taste-source">{form.musicTaste.source}</output>
    <output data-testid="music-taste">{JSON.stringify(toPayload(form).brief.musicTaste)}</output>
    <CommissionConfigForm
      form={form}
      patchForm={(path, value) => setForm((prev) => patchFormState(prev, path, value))}
      saving={false}
      onSave={onSave}
    />
    </>
  );
}

beforeEach(() => {
  api.getProviders.mockResolvedValue({ providers: [] });
  api.getProviderCatalog.mockResolvedValue({ harnesses: [], compatibility: {} });
  api.getSketchWriter.mockResolvedValue({ provider: 'Example Local', model: 'small' });
  api.getSettings.mockResolvedValue({});
  api.listImageModels.mockResolvedValue([]);
  api.listVideoModels.mockResolvedValue([]);
  api.getVideoGenModelContext.mockResolvedValue({ models: [], usableBackends: ['local'] });
  api.listUniverseNames.mockResolvedValue([]);
  api.listUniverseStyles.mockResolvedValue([]);
  api.listMoodBoardNames.mockResolvedValue([]);
  api.listMusicEngines.mockResolvedValue({
    defaultEngine: 'musicgen',
    engines: [{
      id: 'musicgen', name: 'MusicGen', maxDurationSec: 30, ready: true, runtimeReady: true, modelReady: true,
      platformSupported: true, cudaRequired: false, defaultModelId: 'default-model',
      models: [{ id: 'default-model', name: 'Default model' }],
    }],
  });
});

describe('CommissionConfigForm music taste controls', () => {
  it('shows the taste source and exposes window, anchors, exploration, engine, and model', async () => {
    render(<Harness />);
    expect(screen.getByRole('checkbox', { name: /use my digital twin music taste/i })).toBeChecked();
    expect(screen.getByText('Taste source: Digital Twin profile')).toBeInTheDocument();
    expect(screen.queryByLabelText('Taste source')).not.toBeInTheDocument();
    expect(screen.queryByRole('combobox', { name: 'Taste source' })).not.toBeInTheDocument();
    expect(screen.getByTestId('music-taste-source')).toHaveTextContent('digital-twin');
    expect(screen.getByLabelText('Listening window')).toHaveValue('month');
    expect(screen.getByLabelText('Anchors per run')).toHaveValue(3);
    expect(screen.getByLabelText('Exploration (%)')).toHaveValue(20);
    await waitFor(() => expect(screen.getByLabelText('Music engine')).toContainHTML('MusicGen'));
    expect(screen.getByLabelText('Music model')).toContainHTML('Default model');
    expect(api.listMusicEngines).toHaveBeenCalledWith({ silent: true });
    expect(screen.queryByText('Choose an installed engine', { exact: false })).not.toBeInTheDocument();
    expect(screen.queryByText('Install them from Music', { exact: false })).not.toBeInTheDocument();
  });

  it('shows an actionable warning when the picked runtime is unavailable', async () => {
    api.listMusicEngines.mockResolvedValueOnce({
      defaultEngine: 'musicgen',
      engines: [{
        id: 'musicgen', name: 'MusicGen', maxDurationSec: 30, ready: false, runtimeReady: false, modelReady: true,
        platformSupported: true, cudaRequired: false, defaultModelId: 'default-model', models: [],
      }],
    });
    render(<Harness musicTaste={{ musicEngineId: 'musicgen' }} />);
    expect(await screen.findByText(/install its runtime from music/i)).toBeInTheDocument();
  });

  it('warns when a configured model disappeared from the live engine catalog', async () => {
    render(<Harness musicTaste={{ musicEngineId: 'musicgen', musicModelId: 'removed-model' }} />);
    expect(await screen.findByText(/configured music model is no longer available/i)).toBeInTheDocument();
  });

  it.each([
    ['insufficient', /requires at least 20 GB of VRAM/i],
    ['unknown-size', /VRAM requirement.*has not been measured/i],
  ])('warns that the selected CUDA engine has %s VRAM', async (vramState, warning) => {
    api.listMusicEngines.mockResolvedValueOnce({
      defaultEngine: 'minimax',
      engines: [{
        id: 'minimax', name: 'MiniMax', maxDurationSec: 300, platformSupported: true, runtimeReady: true,
        cudaRequired: true, cudaState: 'available', vramState, minVramGb: 20, maxVramGb: 12,
        fixedModelInstall: true, modelReady: true, modelReadyById: { default: true },
        models: [{ id: 'default', name: 'Default' }], defaultModelId: 'default',
      }],
    });
    render(<Harness musicTaste={{ musicEngineId: 'minimax' }} />);
    expect(await screen.findByText(warning)).toBeInTheDocument();
  });

  it('warns for uncached selected weights even when the default weights are cached', async () => {
    api.listMusicEngines.mockResolvedValueOnce({
      defaultEngine: 'minimax-mlx',
      engines: [{
        id: 'minimax-mlx', name: 'MiniMax MLX', maxDurationSec: 300, platformSupported: true, runtimeReady: true,
        fixedModelInstall: true, modelReady: true, modelReadyById: { '8bit': true, bf16: false },
        models: [{ id: '8bit', name: '8-bit' }, { id: 'bf16', name: 'BF16' }], defaultModelId: '8bit',
      }],
    });
    render(<Harness musicTaste={{ musicModelId: 'bf16' }} />);
    const warning = /selected MiniMax MLX model weights are not installed/i;
    expect(await screen.findByText(warning)).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Music model'), { target: { value: '8bit' } });
    expect(screen.queryByText(warning)).not.toBeInTheDocument();
  });

  it('lets the user disable taste mode without losing the music commission', async () => {
    render(<Harness />);
    await waitFor(() => {
      expect(api.listMusicEngines).toHaveBeenCalled();
      expect(api.getProviders).toHaveBeenCalled();
      expect(api.getSettings).toHaveBeenCalled();
    });
    fireEvent.click(screen.getByRole('checkbox', { name: /use my digital twin music taste/i }));
    expect(screen.queryByLabelText('Listening window')).not.toBeInTheDocument();
    expect(screen.getByLabelText('Creative output')).toHaveValue('music');
  });
});

describe('CommissionConfigForm music length', () => {
  const engine = (id, name, maxDurationSec, more) => ({
    id, name, maxDurationSec, platformSupported: true, runtimeReady: true, defaultModelId: `${id}-model`, models: [{ id: `${id}-model`, name: `${name} model` }], ...more,
  });
  const musicgen = engine('musicgen', 'MusicGen', 30);
  const acestep = engine('acestep', 'ACE-Step', 240);
  const hosted = engine('gemini-web', 'Gemini app', 300, { hosted: true, durationFixed: true });
  const withEngines = (...engines) => api.listMusicEngines.mockResolvedValue({ defaultEngine: 'musicgen', engines });
  const onSave = vi.fn();
  const save = () => fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  beforeEach(() => vi.clearAllMocks());

  it('says what the only installed engine makes, refuses a longer track and saves a shorter one', async () => {
    withEngines(musicgen, hosted);
    render(<Harness musicTaste={null} generation={{ lengthSeconds: 180 }} onSave={onSave} />);
    expect(await screen.findByText('MusicGen makes at most 30 seconds.')).toBeInTheDocument();
    const field = screen.getByLabelText('Length (sec)');
    expect(field).toHaveValue(180);
    expect(field).toBeInvalid();
    save();
    expect(onSave).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalledWith('MusicGen makes at most 30 seconds. Enter a shorter length.');
    fireEvent.change(field, { target: { value: '30' } });
    save();
    expect(onSave).toHaveBeenCalledOnce();
  });

  it('accepts what the longest installed engine makes and names the one a shorter track uses', async () => {
    withEngines(musicgen, acestep);
    render(<Harness musicTaste={null} generation={{ lengthSeconds: 180 }} onSave={onSave} />);
    expect(await screen.findByText('ACE-Step makes at most 240 seconds.')).toBeInTheDocument();
    save();
    expect(onSave).toHaveBeenCalledOnce();
    fireEvent.change(screen.getByLabelText('Length (sec)'), { target: { value: '20' } });
    expect(screen.getByText('A track of this length uses MusicGen. ACE-Step makes at most 240 seconds.')).toBeInTheDocument();
  });

  it('holds a taste commission to the engine it picked, and an engine picks its own model', async () => {
    withEngines(musicgen, acestep, hosted);
    render(<Harness musicTaste={{ musicEngineId: 'musicgen' }} generation={{ lengthSeconds: 180 }} onSave={onSave} />);
    expect(await screen.findByText('MusicGen makes at most 30 seconds.')).toBeInTheDocument();
    save();
    expect(onSave).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText('Music engine'), { target: { value: 'gemini-web' } });
    expect(screen.getByText('Gemini app chooses the length.')).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Music engine'), { target: { value: '' } });
    expect(screen.getByLabelText('Music engine')).toHaveDisplayValue('Automatic');
    expect(screen.getByText('ACE-Step makes at most 240 seconds.')).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Music model'), { target: { value: 'acestep-model' } });
    expect(JSON.parse(screen.getByTestId('music-taste').textContent)).toMatchObject({ musicEngineId: 'acestep', musicModelId: 'acestep-model' });
  });

  it.each([
    ['music', { lengthSeconds: 20 }],
    ['music-video', { durationMode: 'auto' }],
  ])('warns that a %s commission makes nothing while no local engine is ready', async (targetAbility, generation) => {
    withEngines(engine('musicgen', 'MusicGen', 30, { runtimeReady: false }), hosted);
    render(<Harness musicTaste={null} targetAbility={targetAbility} generation={generation} />);
    expect(await screen.findByText(/No music engine is ready on this machine/)).toBeInTheDocument();
  });

  it('says when the music of a music video is shorter than the picture, and still saves', async () => {
    withEngines(musicgen);
    render(<Harness musicTaste={null} targetAbility="music-video" generation={{ durationMode: 'manual', targetDurationSeconds: 60 }} onSave={onSave} />);
    expect(await screen.findByText('The music repeats after 30 seconds. MusicGen makes no longer track.')).toBeInTheDocument();
    save();
    expect(onSave).toHaveBeenCalledOnce();
  });
});

describe('CommissionConfigForm style source', () => {
  const renderLook = (targetAbility, taste) => render(<CommissionConfigForm
    form={toForm({
      targetAbility,
      brief: { intent: 'x', constraints: { moodBoardId: 'b1' }, musicTaste: taste ? { source: 'digital-twin' } : null },
    })}
    patchForm={() => {}} saving={false} onSave={() => {}}
  />);

  it.each([
    ['hushed, rain-grey', 'The music prompt adds: “Mood: hushed, rain-grey.”'],
    ['', 'This look has no text, so it has no effect on the music.'],
  ])('tells a taste-aware music commission what its look adds (%s)', async (mood, text) => {
    api.getCommissionMusicMood.mockResolvedValue({ mood });
    renderLook('music', true);
    expect(await screen.findByText(text)).toBeInTheDocument();
    expect(api.getCommissionMusicMood).toHaveBeenCalledWith({ universeId: '', moodBoardId: 'b1' }, { silent: true });
  });

  it.each([['music', false], ['video', true]])('reads no mood words for %s (taste %s)', async (ability, taste) => {
    renderLook(ability, taste);
    await act(async () => {});
    expect(api.getCommissionMusicMood).not.toHaveBeenCalled();
  });

  it('picks a universe, previews its style tags, and picks a mood board', async () => {
    api.listUniverseNames.mockResolvedValue([{ id: 'u1', name: 'Example Universe' }]);
    api.listUniverseStyles.mockResolvedValue([{ id: 'u1', name: 'Example Universe', influences: { embrace: ['ink wash'], avoid: ['neon'] } }]);
    api.listMoodBoardNames.mockResolvedValue([{ id: 'b1', name: 'Example Board' }]);
    let latest;
    function StyleHarness() {
      const [form, setForm] = useState(toForm({ brief: { intent: 'a drifting city' } }));
      latest = form;
      return (
        <CommissionConfigForm
          form={form}
          patchForm={(path, value) => setForm((prev) => patchFormState(prev, path, value))}
          saving={false}
          onSave={() => {}}
        />
      );
    }
    render(<StyleHarness />);
    await waitFor(() => expect(screen.getByLabelText('Universe')).toContainHTML('Example Universe'));
    fireEvent.change(screen.getByLabelText('Universe'), { target: { value: 'u1' } });
    expect(await screen.findByText('ink wash')).toBeInTheDocument();
    expect(screen.getByText('neon')).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Mood board'), { target: { value: 'b1' } });
    expect(latest.styleSource).toEqual({ universeId: 'u1', moodBoardChoice: 'b1' });
  });
});

describe('CommissionConfigForm video duration controls', () => {
  it('defaults to Creative Director choice and reveals a manual length when selected', async () => {
    function VideoHarness() {
      const [form, setForm] = useState(toForm({ brief: { intent: 'a drifting city' } }));
      return (
        <CommissionConfigForm
          form={form}
          patchForm={(path, value) => setForm((prev) => patchFormState(prev, path, value))}
          saving={false}
          onSave={() => {}}
        />
      );
    }
    render(<VideoHarness />);
    await waitFor(() => {
      expect(api.getProviders).toHaveBeenCalled();
      expect(api.getSettings).toHaveBeenCalled();
    });
    expect(screen.getByLabelText('Video length')).toHaveValue('auto');
    expect(screen.queryByLabelText('Duration (sec)')).not.toBeInTheDocument();
    expect(screen.getByText(/at most 10 seconds on a cloud backend/)).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Video length'), { target: { value: 'manual' } });
    expect(screen.getByLabelText('Duration (sec)')).toHaveValue(10);
  });

  describe('with a chosen local model', () => {
    const onSave = vi.fn();
    function StoredHarness({ generation }) {
      const [form, setForm] = useState(toForm({
        brief: { intent: 'a drifting city' },
        generation: { durationMode: 'manual', targetDurationSeconds: 60, quality: 'high', videoMode: 'local', ...generation },
      }));
      return <CommissionConfigForm form={form} patchForm={(path, value) => setForm((prev) => patchFormState(prev, path, value))} saving={false} onSave={onSave} />;
    }
    beforeEach(() => {
      vi.clearAllMocks();
      api.listVideoModels.mockResolvedValue([
        { id: 'example-listed', name: 'Example Listed', frameOptions: [107, 243, 362], fpsOptions: [24] },
        { id: 'example-open', name: 'Example Open' },
      ]);
    });

    it('shows a chosen model that is gone from this machine, and not the default', async () => {
      render(<StoredHarness generation={{ videoModelId: 'example-removed' }} />);
      fireEvent.click(screen.getByRole('button', { name: /^Video example-removed/ }));
      expect(await screen.findByRole('option', { name: 'example-removed (not on this machine)' })).toBeInTheDocument();
      expect(screen.getByLabelText('Local video model')).toHaveDisplayValue('example-removed (not on this machine)');
    });

    it('opens a longer stored length, refuses it at the save and saves the lowered one', async () => {
      render(<StoredHarness generation={{ videoModelId: 'example-listed' }} />);
      expect(await screen.findByText('Example Listed makes at most 15 seconds.')).toBeInTheDocument();
      const field = screen.getByLabelText('Duration (sec)');
      expect(field).toHaveValue(60);
      expect(field).toHaveAttribute('max', '15');
      expect(field).toBeInvalid();
      fireEvent.click(screen.getByRole('button', { name: 'Save' }));
      expect(onSave).not.toHaveBeenCalled();
      expect(toast.error).toHaveBeenCalledWith('Example Listed makes at most 15 seconds. Enter a shorter duration or choose another model.');
      fireEvent.change(field, { target: { value: '5' } });
      expect(screen.getByText('Example Listed makes at most 15 seconds. This one will be 4.5 seconds, the nearest it makes.')).toBeInTheDocument();
      fireEvent.change(field, { target: { value: '15' } });
      fireEvent.click(screen.getByRole('button', { name: 'Save' }));
      expect(onSave).toHaveBeenCalledOnce();
    });

    it.each([
      ['a model without a frame list', { videoModelId: 'example-open' }],
      ['the default model', { videoModelId: null }],
      ['a hosted backend', { videoMode: 'grok', videoModelId: null }],
    ])('keeps the wide range for %s', async (_what, generation) => {
      render(<StoredHarness generation={generation} />);
      await waitFor(() => expect(api.listVideoModels).toHaveBeenCalled());
      expect(screen.getByLabelText('Duration (sec)')).toHaveAttribute('max', '600');
      fireEvent.click(screen.getByRole('button', { name: 'Save' }));
      expect(onSave).toHaveBeenCalledOnce();
    });
  });
});


it('keeps a newly selected model when that selection clears unsupported effort', async () => {
  api.getProviders.mockResolvedValue({ providers: [{ id: 'agent', type: 'cli', enabled: true, name: 'Example agent', models: ['thinking', 'plain'], effortLevels: ['low', 'high'], effortLevelsByModel: { thinking: ['low', 'high'], plain: [] } }] });
  render(<Harness assignment={{ providerId: 'agent', model: 'thinking', effort: 'high' }} />);
  fireEvent.click(screen.getByRole('button', { name: 'Writer thinking' }));
  await waitFor(() => expect(screen.getByLabelText('Thinking effort')).toHaveValue('high'));
  const modelSelect = screen.getAllByRole('combobox').find(select => [...select.options].some(option => option.value === 'plain'));
  fireEvent.change(modelSelect, { target: { value: 'plain' } });
  expect(JSON.parse(screen.getByTestId('assignment').textContent)).toEqual({ providerId: 'agent', model: 'plain', effort: '' });
});

describe('CommissionConfigForm backends that are not set up', () => {
  const missing = /backend is not set up/;
  const renderForm = (record) => render(<CommissionConfigForm form={toForm(record)} patchForm={() => {}} saving={false} onSave={() => {}} />);
  const videoOn = (videoMode) => renderForm({ targetAbility: 'video', generation: { videoMode } });
  const settle = () => waitFor(() => expect(api.getVideoGenModelContext).toHaveBeenCalled()).then(() => act(async () => {}));

  // The image switches say nothing about video: these are usable while every one of them is off.
  it.each(['reactor', 'vivix', 'gemini'])('says nothing about a usable %s video backend', async (videoMode) => {
    api.getVideoGenModelContext.mockResolvedValue({ usableBackends: ['local', 'reactor', 'vivix', 'gemini'] });
    videoOn(videoMode);
    await settle();
    expect(screen.queryByText(missing)).not.toBeInTheDocument();
  });

  it('warns about a video backend without a key on a music video, which offers no image backend', async () => {
    api.getSettings.mockResolvedValue({ imageGen: { fal: { enabled: true } } });
    renderForm({ targetAbility: 'music-video', generation: { videoMode: 'fal', imageMode: 'fal' } });
    expect(await screen.findByText(missing)).toBeInTheDocument();
    expect(screen.queryByLabelText('Image backend')).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Media Gen Settings' })).toHaveAttribute('href', '/media/image?settings=1');
  });

  it.each([
    ['is loading', () => new Promise(() => {})],
    ['could not be read', () => Promise.reject(new Error('offline'))],
  ])('says nothing while the video context %s', async (_what, answer) => {
    api.getVideoGenModelContext.mockImplementation(answer);
    videoOn('fal');
    await settle();
    expect(screen.queryByText(missing)).not.toBeInTheDocument();
  });
});

describe('CommissionConfigForm quality', () => {
  function QualityHarness({ targetAbility, generation, onSave = () => {} }) {
    const [form, setForm] = useState(() => toForm({ brief: { intent: 'a drifting city' }, targetAbility, generation: { quality: 'high', ...generation } }));
    return <CommissionConfigForm form={form} patchForm={(path, value) => setForm((prev) => patchFormState(prev, path, value))} saving={false} onSave={() => onSave(toPayload(form))} />;
  }
  const IGNORED = 'Cloud backends ignore Quality.';

  it.each([
    ['image', { imageMode: 'codex' }, false],
    ['video', { videoMode: 'grok' }, false],
    ['music-video', { videoMode: 'grok' }, false],
    ['image', { imageMode: 'local' }, true],
    ['image', { imageMode: 'external' }, true],
    ['image', { imageMode: 'auto' }, true, IGNORED],
    ['video', { videoMode: 'local' }, true],
    ['video', { videoMode: 'auto' }, true, IGNORED],
    ['music-video', { videoMode: 'local' }, true],
  ])('for %s on %j is shown: %s', async (targetAbility, generation, shown, note) => {
    render(<QualityHarness targetAbility={targetAbility} generation={generation} />);
    await waitFor(() => expect(api.getSettings).toHaveBeenCalled());
    expect(Boolean(screen.queryByLabelText('Quality'))).toBe(shown);
    expect(Boolean(screen.queryByText(IGNORED))).toBe(Boolean(note));
  });

  it('is kept and saved while a hosted backend hides it', async () => {
    const onSave = vi.fn();
    render(<QualityHarness targetAbility="video" generation={{ videoMode: 'local' }} onSave={onSave} />);
    fireEvent.change(await screen.findByLabelText('Video backend'), { target: { value: 'grok' } });
    expect(screen.queryByLabelText('Quality')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(onSave).toHaveBeenCalledWith(expect.objectContaining({ generation: expect.objectContaining({ quality: 'high', videoMode: 'grok' }) }));
    fireEvent.change(screen.getByLabelText('Video backend'), { target: { value: 'local' } });
    expect(screen.getByLabelText('Quality')).toHaveValue('high');
  });
});

describe('CommissionConfigForm shape that a backend does not render', () => {
  const issue = (label) => `${label} renders 16:9 or 9:16 video only, not 1:1. Change the aspect ratio or choose another video backend.`;
  function ShapeHarness({ record }) {
    const [form, setForm] = useState(() => toForm(record));
    return <CommissionConfigForm form={form} patchForm={(path, value) => setForm((prev) => patchFormState(prev, path, value))} saving={false} onSave={() => {}} />;
  }
  it.each([
    ['a video', { targetAbility: 'video', generation: { aspectRatio: '1:1', videoMode: 'auto' } }, 'Video backend'],
    ['a sketch set', { sketchSet: { counts: { image: 0, clip: 1 } }, generation: { aspectRatio: '1:1' } }, 'Clip backend'],
  ])('is named for %s once both are picked', async (_what, record, label) => {
    render(<ShapeHarness record={record} />);
    const backend = await screen.findByLabelText(label);
    expect(screen.queryByText(/video only/)).not.toBeInTheDocument();
    for (const [mode, name] of [['gemini', 'Gemini'], ['google', 'Google']]) {
      fireEvent.change(backend, { target: { value: mode } });
      expect(screen.getByText(issue(name))).toBeInTheDocument();
    }
    fireEvent.change(screen.getByLabelText('Aspect ratio'), { target: { value: '9:16' } });
    expect(screen.queryByText(/video only/)).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Aspect ratio'), { target: { value: '1:1' } });
    fireEvent.change(backend, { target: { value: 'vivix' } });
    expect(screen.queryByText(/video only/)).not.toBeInTheDocument();
  });
});

describe('CommissionConfigForm visual planning', () => {
  it.each(['image', 'video'])('offers only tool-free provider choices for %s commissions', async targetAbility => {
    api.getProviders.mockResolvedValue({ providers: [
      { id: 'fixture-api', name: 'Example API', type: 'api', models: ['test'] },
      { id: 'safe-cli', name: 'Tool-free CLI', type: 'cli', toolFreeOneShot: true, models: ['test'] },
      { id: 'readonly-cli', name: 'Read-only CLI', type: 'cli', authoringOneShot: true, models: ['test'] },
      { id: 'old-tui', name: 'Existing TUI', type: 'tui', models: ['test'] },
    ] });
    render(<Harness targetAbility={targetAbility} assignment={{ providerId: 'old-tui' }} />);
    expect(await screen.findByText(/saved provider cannot run this commission without tools/i)).toBeInTheDocument();
    const provider = screen.getByLabelText('Provider');
    expect(Array.from(provider.options).map(option => option.value)).toEqual(expect.arrayContaining(['fixture-api', 'safe-cli']));
    expect(Array.from(provider.options).find(option => option.value === 'readonly-cli')).toBeUndefined();
    fireEvent.change(provider, { target: { value: 'fixture-api' } });
    await waitFor(() => expect(screen.queryByText(/saved provider cannot run/)).not.toBeInTheDocument());
  });

  it.each(['image', 'video'])('does not warn about a composed API combination for %s commissions', async targetAbility => {
    api.getProviders.mockResolvedValue({ providers: [
      { id: 'fixture-api', name: 'Example API', type: 'api', models: ['test'] },
    ] });
    render(<Harness targetAbility={targetAbility} assignment={{ providerId: 'direct.api@example-service' }} />);
    await waitFor(() => expect(Array.from(screen.getByLabelText('Provider').options).map(option => option.value)).toContain('fixture-api'));
    expect(screen.queryByText(/cannot run this commission without tools/i)).not.toBeInTheDocument();
  });

  it.each(['image', 'video'])('still warns about a composed TUI combination for %s commissions', async targetAbility => {
    api.getProviders.mockResolvedValue({ providers: [
      { id: 'fixture-api', name: 'Example API', type: 'api', models: ['test'] },
    ] });
    render(<Harness targetAbility={targetAbility} assignment={{ providerId: 'direct.tui@example-service' }} />);
    expect(await screen.findByText(/saved provider cannot run this commission without tools/i)).toBeInTheDocument();
  });
});

describe('CommissionConfigForm sketch set', () => {
  const renderSet = (assignment) => render(<CommissionConfigForm form={toForm({ sketchSet: {}, assignment })} patchForm={() => {}} saving={false} onSave={() => {}} />);

  it('names the local model a set without its own model uses, or says why there is none', async () => {
    const { unmount } = renderSet();
    expect(await screen.findByText('The default is now Example Local with small.')).toBeInTheDocument();
    unmount();
    api.getSketchWriter.mockResolvedValue({ reason: 'None is set up.' });
    renderSet();
    expect(await screen.findByText('None is set up.')).toHaveClass('text-port-warning');
  });

  it('says nothing about the default once a model is chosen', async () => {
    api.getProviders.mockResolvedValue({ providers: [{ id: 'example-api', name: 'Example API', type: 'api', models: [] }] });
    renderSet({ providerId: 'example-api' });
    await waitFor(() => expect(screen.getByLabelText('Provider')).toHaveValue('example-api'));
    expect(api.getSketchWriter).not.toHaveBeenCalled();
  });

  it('offers only providers that answer without tools, starts on local renderers and says what a paid one bills', async () => {
    api.getSettings.mockResolvedValue({ imageGen: { codex: { enabled: true } } });
    api.getVideoGenModelContext.mockResolvedValue({ usableBackends: ['local'], defaultModel: 'example-fixed', models: [{ id: 'example-fixed', frameOptions: [107, 124], fpsOptions: [24] }] });
    api.getProviders.mockResolvedValue({ providers: [
      { id: 'example-api', name: 'Example API', type: 'api', models: [] },
      { id: 'example-tui', name: 'Example TUI', type: 'tui', models: [] },
    ] });
    let latest;
    function SketchHarness() {
      const [form, setForm] = useState(dailySketchSetForm);
      latest = form;
      return <CommissionConfigForm form={form} patchForm={(path, value) => setForm((prev) => patchFormState(prev, path, value))} saving={false} onSave={() => {}} />;
    }
    render(<SketchHarness />);
    await waitFor(() => expect(screen.getByLabelText('Provider')).toContainHTML('Example API'));
    expect(screen.getByLabelText('Provider')).not.toContainHTML('Example TUI');
    expect(screen.queryByLabelText('Creative output')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Clip backend')).not.toBeInTheDocument();

    const images = screen.getByLabelText('Image backend');
    expect(images).toHaveValue('local');
    expect(images).not.toContainHTML('Auto');
    expect(await screen.findByText(/This image backend is not set up/)).toBeInTheDocument();
    fireEvent.change(images, { target: { value: 'fal' } });
    expect(screen.getByText(/bills 3 images/)).toBeInTheDocument();
    fireEvent.change(images, { target: { value: 'codex' } });
    expect(screen.queryByText(/This image backend is not set up|bills/)).not.toBeInTheDocument();

    fireEvent.change(screen.getByLabelText('Video clips'), { target: { value: '2' } });
    expect(screen.getByLabelText('Clip backend')).toHaveValue('local');
    expect(await screen.findByText('Your default video model makes each clip 4.5 seconds long.')).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Clip backend'), { target: { value: 'runway' } });
    expect(await screen.findByText(/This clip backend is not set up/)).toBeInTheDocument();
    expect(screen.getByText(/bills 2 clips/)).toBeInTheDocument();
    expect(screen.queryByText(/makes each clip/)).not.toBeInTheDocument();

    expect(screen.getByLabelText('Writing form')).toHaveValue('prose');
    expect(screen.getByLabelText('Writing tense')).toHaveValue('auto');
    fireEvent.change(screen.getByLabelText('Writing form'), { target: { value: 'poetry' } });
    fireEvent.change(screen.getByLabelText('Writing tense'), { target: { value: 'present' } });
    fireEvent.change(screen.getByLabelText('Writing'), { target: { value: '0' } });
    expect(screen.queryByLabelText('Writing form')).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Writing'), { target: { value: '1' } });
    expect(screen.getByLabelText('Writing form')).toHaveValue('poetry');
    expect(screen.getByLabelText('Writing tense')).toHaveValue('present');
    fireEvent.click(screen.getByRole('checkbox', { name: /unfinished/ }));
    fireEvent.change(screen.getByRole('slider', { name: 'Explore: 25%' }), { target: { value: '60' } });
    fireEvent.change(screen.getByLabelText(/Notes for coming runs/), { target: { value: ' Tape wobble \n\n Dry drums' } });
    expect(toPayload(latest).sketchSet).toEqual({
      counts: { image: 3, clip: 2, synth: 0, text: 1 }, imageMode: 'codex', clipMode: 'runway', sources: ['board', 'mashup', 'idea'], explorePercent: 60,
      notes: ['Tape wobble', 'Dry drums'], textForm: 'poetry', textTense: 'present',
    });
    expect(latest.brief.intent).toBe('');
    expect(validateForm(latest)).toBeNull();

    fireEvent.change(screen.getByLabelText('Writing'), { target: { value: '4' } });
    expect(validateForm(latest)).toBe('Choose 1 to 8 sketches in total');
  });
});

describe('CommissionConfigForm catalog entries', () => {
  it('names stored entries, marks a deleted one, and adds and removes up to the limit', async () => {
    const stored = ['ing-1', 'ing-2', 'ing-3', 'ing-4', 'ing-5', 'ing-6', 'gone'];
    api.getCatalogIngredientCards.mockResolvedValue(stored.slice(0, 6).map((id) => ({ id, name: `Entry ${id}`, payload: {} })));
    api.listCatalogIngredients.mockResolvedValue({ items: [{ id: 'new-1', name: 'Lighthouse', type: 'place', payload: {} }, { id: 'new-2', name: 'Keeper', type: 'character', payload: {} }] });
    let saved;
    function SeedHarness() {
      const [form, setForm] = useState(toForm({ brief: { intent: 'x', seedRefs: stored } }));
      saved = toPayload(form).brief.seedRefs;
      return <CommissionConfigForm form={form} patchForm={(path, value) => setForm((prev) => patchFormState(prev, path, value))} saving={false} onSave={() => {}} />;
    }
    render(<SeedHarness />);
    fireEvent.click(screen.getByText('7 catalog entries'));
    expect(await screen.findByText('Entry ing-1')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Remove Missing entry (gone)' }));
    fireEvent.click(screen.getByRole('button', { name: 'Add entries' }));
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Select Keeper' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select Lighthouse' }));
    fireEvent.click(screen.getByRole('button', { name: 'Add Selected' }));
    expect(saved.slice(0, 6)).toEqual(stored.slice(0, 6));
    expect(saved.slice(6).sort()).toEqual(['new-1', 'new-2']);
    expect(saved).toHaveLength(8);
    expect(screen.getByRole('button', { name: 'Add entries' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Remove Keeper' }));
    expect(saved).not.toContain('new-2');
    expect(screen.getByRole('button', { name: 'Add entries' })).toBeEnabled();
  });
});

describe('visual production setup', () => {
  it('combines a picked cast member, saved and temporary designs, a mood board and independent renderers', async () => {
    const keeper = { id: 'cat-chr-1', type: 'character', name: 'Keeper', payload: {}, thumbnailKey: 'keeper.png' };
    api.getCatalogIngredientCards.mockResolvedValue([keeper]);
    api.listCatalogIngredients.mockResolvedValue({ items: [keeper] });
    api.listUniverseNames.mockResolvedValue([{ id: 'u1', name: 'Island' }]);
    api.listMoodBoardNames.mockResolvedValue([{ id: 'b1', name: 'Storm' }]);
    api.listImageModels.mockResolvedValue([{ id: 'wide', name: 'Landscape' }, { id: 'portrait', name: 'Portrait' }]);
    api.listVideoModels.mockResolvedValue([{ id: 'motion', name: 'Motion' }]);
    api.getProviders.mockResolvedValue({ providers: [{ id: 'design', name: 'Design API', type: 'api', models: ['writer'] }] });
    let latest;
    function Editor() {
      const [form, setForm] = useState(toForm({ name: 'Island series', brief: { intent: 'A keeper lights the lamp' } }));
      latest = form;
      return <CommissionConfigForm form={form} patchForm={(path, value) => setForm(prev => patchFormState(prev, path, value))} onSave={() => {}} />;
    }
    const change = (label, value) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
    const click = name => fireEvent.click(screen.getByRole('button', { name }));
    render(<Editor />);
    await waitFor(() => expect(screen.getByLabelText('Universe')).toContainHTML('Island'));
    change('Creative output', 'film');
    change('Video length', '8');
    change('Aspect ratio', '9:16');
    change('Quality', 'high');
    change('Universe', 'u1');
    change('Mood board', 'b1');
    expect(screen.getByLabelText('Universe')).toHaveValue('u1');
    expect(screen.getByLabelText('Mood board')).toHaveValue('b1');
    click('Add cast member');
    click('Choose cast member');
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Select Keeper' }));
    expect(api.listCatalogIngredients).toHaveBeenCalledWith(expect.objectContaining({ type: 'character' }));
    click('Add Selected');
    const keeperLink = await screen.findByRole('link', { name: 'Keeper' });
    expect(keeperLink).toHaveAttribute('href', '/casting/cat-chr-1');
    // Both the open editor's link and its summary tile ask for the small picture.
    for (const owner of [keeperLink, screen.getByTitle('Keeper')]) {
      expect(owner.querySelector('img')).toHaveAttribute('src', '/data/image-thumbnails/keeper.webp');
    }
    // The thumbnail and then the original fail: the tile shows its type icon, not a "Syncing" label.
    const tile = screen.getByTitle('Keeper');
    fireEvent.error(tile.querySelector('img'));
    fireEvent.error(tile.querySelector('img'));
    expect(tile.querySelector('img')).toBeNull();
    expect(tile.querySelector('svg')).not.toBeNull();
    expect(tile).not.toHaveTextContent('Syncing');
    click('Add cast member');
    click('Invent cast member');
    change('Save cast member 2', 'new');
    change('Number of new cast member 2', '2');
    change('Direction for cast member 2', 'Twin navigators');
    api.getMoodBoard.mockResolvedValue({ items: [
      { id: 'pin-1', type: 'text', text: 'Copper buttons' },
      { id: 'pin-2', type: 'image', imageUrl: 'https://example.invalid/pin.png' },
      { id: 'pin-3', type: 'image', mediaKey: 'image:lamp.png' },
    ] });
    fireEvent.change(screen.getByLabelText('Sample one pin per subject'), { target: { value: 'b1' } });
    click('Preview sample pins');
    expect(await screen.findByText('Copper buttons')).toBeInTheDocument();
    expect(screen.queryByAltText('Board pin')).toBeNull();
    fireEvent.click(screen.getByLabelText('Render a sheet for each'));
    expect(screen.getByAltText('Board pin')).toHaveAttribute('src', '/data/image-thumbnails/lamp.webp');
    expect(screen.getByLabelText(/Render an opening frame/)).toBeChecked();
    click('Add environment');
    click('Invent environment');
    click('Add object');
    click('Invent object');
    await waitFor(() => expect(screen.getByLabelText('Design provider')).toContainHTML('Design API'));
    click(/^Design /);
    expect(screen.getByLabelText('Design provider')).toBeVisible();
    change('Design provider', 'design');
    change('Design model', 'writer');
    click(/^References /);
    expect(screen.getByLabelText('Reference images')).toBeVisible();
    change('Reference images', 'local');
    change('Reference image model', 'wide');
    click(/^Cast sheets /);
    expect(screen.getByLabelText('Cast sheets')).toBeVisible();
    change('Cast sheets', 'local');
    change('Cast sheet model', 'portrait');
    click(/^Video /);
    expect(screen.getByLabelText('Video backend')).toBeVisible();
    change('Video backend', 'local');
    change('Local video model', 'motion');
    expect(screen.queryByRole('region', { name: 'Brief preview' })).toBeNull();
    click('Read brief');
    const review = screen.getByRole('region', { name: 'Brief preview' });
    expect(review).toHaveTextContent('Film project · 8 sec');
    expect(review).toHaveTextContent('Take cinematography cues from Storm');
    expect(review).toHaveTextContent('Design 2 new cast members using one random pin each from Storm and save to Casting');
    expect(review).toHaveTextContent('Twin navigators');
    expect(review).toHaveTextContent('References · Landscape / Cast sheets · Portrait / Video · Motion');
    click('Hide brief');
    const payload = toPayload(latest);
    expect(validateForm(latest)).toBeNull();
    expect(payload.brief.constraints).toEqual({ universeId: 'u1', moodBoardId: 'b1' });
    expect(payload.brief.production).toMatchObject({
      destination: 'film', fileInUniverse: true, openingFrame: true,
      subjects: [
        { type: 'character', ingredientId: keeper.id, source: 'existing' },
        { type: 'character', source: 'new', count: 2, sheet: true, direction: 'Twin navigators', sampleBoardId: 'b1' },
        { type: 'place', source: 'temporary' }, { type: 'object', source: 'temporary' },
      ],
      references: { mode: 'local', modelId: 'wide' }, castSheets: { mode: 'local', modelId: 'portrait' },
    });
    expect(payload.generation).toMatchObject({ videoModelId: 'motion', quality: 'high', aspectRatio: '9:16', targetDurationSeconds: 8 });
    expect(payload.assignment.design).toEqual({ providerId: 'design', model: 'writer' });
    expect(toPayload(toForm(payload))).toEqual(payload);
    change('Creative output', 'music');
    await act(async () => {});
    expect(toPayload(latest).brief.production).toBeNull();
    expect(toPayload(latest).assignment.design).toBeUndefined();
  });
});

describe('CommissionConfigForm More options disclosure', () => {
  function DisclosureHarness({ initialFeedbackWindow } = {}) {
    const [form, setForm] = useState(() => {
      const base = toForm({ name: 'Test commission', brief: { intent: 'Test intent' } });
      return initialFeedbackWindow === undefined ? base : { ...base, feedbackWindow: initialFeedbackWindow };
    });
    return (
      <CommissionConfigForm
        form={form}
        patchForm={(path, value) => setForm((prev) => patchFormState(prev, path, value))}
        saving={false}
        onSave={() => {}}
      />
    );
  }

  it('keeps More options open while clearing and typing a multi-digit feedbackWindow', async () => {
    render(<DisclosureHarness />);
    await act(async () => {});
    const summary = screen.getByText('More options');
    const details = summary.closest('details');
    expect(details).not.toBeNull();
    expect(details.open).toBe(false);

    fireEvent.click(summary);
    expect(details.open).toBe(true);

    const input = screen.getByLabelText(/Recent reactions to steer by/);
    input.focus();
    fireEvent.change(input, { target: { value: '' } });
    expect(details.open).toBe(true);
    expect(document.activeElement).toBe(input);

    fireEvent.change(input, { target: { value: '1' } });
    expect(details.open).toBe(true);
    expect(input).toHaveValue(1);
    expect(document.activeElement).toBe(input);

    fireEvent.change(input, { target: { value: '12' } });
    expect(details.open).toBe(true);
    expect(input).toHaveValue(12);
    expect(document.activeElement).toBe(input);
  });

  it.each(['', -1, 51, 1.5])('opens More options on mount for invalid initial feedbackWindow %p and stays open when fixed', async (initialValue) => {
    render(<DisclosureHarness initialFeedbackWindow={initialValue} />);
    await act(async () => {});
    const summary = screen.getByText('More options');
    const details = summary.closest('details');
    expect(details.open).toBe(true);

    const input = screen.getByLabelText(/Recent reactions to steer by/);
    fireEvent.change(input, { target: { value: '8' } });
    expect(details.open).toBe(true);
    expect(input).toHaveValue(8);

    fireEvent.click(summary);
    expect(details.open).toBe(false);
  });

  it('collapses More options when clicking the summary while feedbackWindow is valid', async () => {
    render(<DisclosureHarness />);
    await act(async () => {});
    const summary = screen.getByText('More options');
    const details = summary.closest('details');
    expect(details.open).toBe(false);

    fireEvent.click(summary);
    expect(details.open).toBe(true);

    fireEvent.change(screen.getByLabelText('Genre (optional)'), { target: { value: 'noir' } });
    expect(details.open).toBe(true);

    fireEvent.click(summary);
    expect(details.open).toBe(false);
  });
});

