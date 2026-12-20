import { describe, it, expect, vi } from 'vitest';
vi.mock('../../services/apiRunwayCatalog.js', async (importOriginal) => ({ ...await importOriginal(), loadRunwayCatalog: vi.fn().mockResolvedValue(undefined) }));
import { render, screen, fireEvent } from '@testing-library/react';
const adapterDownload = vi.hoisted(() => ({ current: { getStatus: () => ({ cached: true }), startWhenIdle: () => {}, cancel: () => {}, queuedModelId: null, statusError: null } }));
vi.mock('../../hooks/useModelDownloadStatus.js', () => ({ useModelDownloadStatus: () => adapterDownload.current }));
vi.mock('../../hooks/useFederatedMediaTarget.js', () => ({ useFederatedMediaTarget: () => ({ peers: [] }) }));
import VideoRenderSettings from './VideoRenderSettings.jsx';
import { RUNWAY_DEFAULT_IMAGE_VIDEO_MODEL } from '../../lib/runwayVideoModels.js';

const base = {
  settings: { backend: 'local', generationMode: 'audioReactive', modelId: '', audioReactiveLora: '', audioReactiveScale: 1.2 },
  saving: false, models: [], modelsLoading: false, defaultModel: '', effectiveModelId: '',
  audioReactiveModels: [], audioReactiveLoras: [], detectedAudioReactiveLora: null,
  audioReactiveReady: false, audioReactiveSelected: true, change: vi.fn(),
};

describe('VideoRenderSettings catalog failure', () => {
  it('preserves an explicitly pinned Runway default model in the selector', () => {
    render(<VideoRenderSettings videoSettings={{ ...base, settings: { ...base.settings, backend: 'runway', runwayModelId: RUNWAY_DEFAULT_IMAGE_VIDEO_MODEL } }} />);
    expect(screen.getByLabelText('Runway cutaway model').value).toBe(RUNWAY_DEFAULT_IMAGE_VIDEO_MODEL);
  });

  it('offers Retry instead of claiming audio-reactive is unavailable', () => {
    const retryCatalog = vi.fn();
    render(<VideoRenderSettings videoSettings={{ ...base, catalogStatus: 'error', retryCatalog }} />);
    expect(screen.queryByText('audio-reactive unavailable')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(retryCatalog).toHaveBeenCalledTimes(1);
  });

  it('keeps the unavailable copy after a successful read', () => {
    render(<VideoRenderSettings videoSettings={{ ...base, catalogStatus: 'ready', retryCatalog: vi.fn() }} />);
    expect(screen.getByText('audio-reactive unavailable')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
  });
});

describe('LTX 2.5 References generation mode (#15482)', () => {
  const ltx = { id: 'ltx25_example', name: 'LTX 2.5 Example', runtime: 'ltx25' };
  const local = { ...base, settings: { ...base.settings, generationMode: 'image' }, audioReactiveSelected: false, models: [ltx],
    ltxReferencesModels: [ltx], ltxReferencesSelected: false, catalogStatus: 'ready' };

  it('lists the mode with an LTX 2.5 model and saves it with that model pinned', () => {
    const change = vi.fn();
    render(<VideoRenderSettings videoSettings={{ ...local, change }} />);
    fireEvent.change(screen.getByLabelText('Scene generation mode'), { target: { value: 'ltxReferences' } });
    expect(change).toHaveBeenCalledWith({ generationMode: 'ltxReferences', modelId: 'ltx25_example' });
  });

  it('disables the option without an LTX 2.5 model and explains the selected mode', () => {
    const { unmount } = render(<VideoRenderSettings videoSettings={{ ...local, models: [], ltxReferencesModels: [] }} />);
    expect(screen.getByRole('option', { name: /LTX 2.5 References/ }).disabled).toBe(true);
    unmount();
    render(<VideoRenderSettings videoSettings={{ ...local, settings: { ...local.settings, generationMode: 'ltxReferences', modelId: 'ltx25_example' }, ltxReferencesSelected: true }} />);
    expect(screen.getByText(/clip references as IC references/)).toBeTruthy();
  });

  it('shows the Ingredients adapter cache state and downloads it in place', () => {
    const startWhenIdle = vi.fn();
    const adapter = { id: 'ic-ingredients-25', repo: 'example/adapter', cached: false };
    adapterDownload.current = { getStatus: (id) => (id === 'ic-ingredients-25' ? adapter : null), startWhenIdle, cancel: vi.fn(), queuedModelId: null, statusError: null };
    const selected = { ...local, settings: { ...local.settings, generationMode: 'ltxReferences', modelId: 'ltx25_example' }, ltxReferencesSelected: true };
    const { rerender } = render(<VideoRenderSettings videoSettings={selected} />);
    fireEvent.click(screen.getByRole('button', { name: /Download/ }));
    expect(startWhenIdle).toHaveBeenCalledWith('ic-ingredients-25');
    adapterDownload.current = { ...adapterDownload.current, getStatus: () => ({ ...adapter, cached: true }) };
    rerender(<VideoRenderSettings videoSettings={{ ...selected }} />);
    expect(screen.getByRole('group', { name: 'LTX 2.5 References adapter' }).textContent).toMatch(/Available/);
  });
});

// Uniquely catches the draft/final ceilings missing from a tiered backend, shown on an untiered one, or saved to the wrong field (#16136).
describe('draft and final clip resolutions', () => {
  it('offers the model tiers on a tiered hosted backend and saves each ceiling', () => {
    const change = vi.fn();
    render(<VideoRenderSettings videoSettings={{ ...base, settings: { backend: 'higgsfield' }, change }} />);
    expect(screen.getByLabelText('Draft clip resolution').textContent).toContain('Draft: lowest (480p)');
    expect(screen.getByLabelText('Final clip resolution').textContent).toContain('Final: highest (1080p)');
    fireEvent.change(screen.getByLabelText('Draft clip resolution'), { target: { value: '720p' } });
    fireEvent.change(screen.getByLabelText('Final clip resolution'), { target: { value: '' } });
    expect(change.mock.calls).toEqual([[{ draftResolution: '720p' }], [{ finalResolution: null }]]);
  });

  it('shows no tier choice on a local backend', () => {
    render(<VideoRenderSettings videoSettings={base} />);
    expect(screen.queryByLabelText('Draft clip resolution')).toBeNull();
  });
});

it('offers the saved draft backend and SeedVR2 resolution in the preferred workflow', () => {
  const change = vi.fn();
  const videoSettings = { ...base, falEnabled: true, settings: { ...base.settings, backend: 'grok' }, change };
  render(<VideoRenderSettings videoSettings={videoSettings} />);
  expect(screen.getByRole('combobox', { name: 'Draft clip backend' })).toHaveValue('grok');
  expect(screen.getByRole('combobox', { name: 'Clip upscaler' })).toHaveValue('fal-seedvr2');
  const target = screen.getByRole('combobox', { name: 'SeedVR2 target resolution' });
  expect(target).toHaveValue('1080p');
  fireEvent.change(target, { target: { value: '1440p' } });
  expect(change).toHaveBeenCalledWith({ upscaleTargetResolution: '1440p' });
  const upscaler = screen.getByRole('combobox', { name: 'Clip upscaler' });
  expect(screen.getByRole('option', { name: 'Real-ESRGAN' }).disabled).toBe(false);
  fireEvent.change(upscaler, { target: { value: 'realesrgan' } });
  expect(change).toHaveBeenLastCalledWith({ upscaleMethod: 'realesrgan' });
});

describe('Grok board-only note (#24727)', () => {
  const grok = { ...base, settings: { ...base.settings, backend: 'grok' }, catalogStatus: 'ready' };
  it('says board renders only when this Mac cannot save unattended Grok clips', () => {
    render(<VideoRenderSettings videoSettings={{ ...grok, grokRestrictedVideo: { imageToVideo: 'unavailable', referenceToVideo: 'ok', version: '2.0.25' } }} />);
    expect(screen.getByTestId('grok-board-only-note').textContent).toMatch(/2\.0\.25.*board renders only/);
    expect(screen.getByRole('option', { name: /board renders only on this Mac/ }).disabled).toBe(false);
  });
  it('shows no note when the capability is ok or unknown', () => {
    render(<VideoRenderSettings videoSettings={{ ...grok, grokRestrictedVideo: null }} />);
    expect(screen.queryByTestId('grok-board-only-note')).toBeNull();
  });
});
