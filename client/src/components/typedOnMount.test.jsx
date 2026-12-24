// A value typed right after a field appears is kept, follows the saved value while untouched,
// and never moves to another record (#25933).
import { useState } from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { renderAndTypeOnMount } from '../test/typeOnMount';
import { MemoryRouter, createMemoryRouter, RouterProvider } from '../lib/router/index.js';
import { STYLE_ID } from '../lib/wrImageDefaults';

vi.mock('./ui/Toast');
vi.mock('./writers-room/StagePromptModelPicker', () => ({ default: () => null }));
vi.mock('../services/apiTracks.js', () => ({ listTrackSummaries: vi.fn(async () => []) }));
vi.mock('../services/apiImageVideo.js', () => ({
  checkImageGenSetup: vi.fn(async () => null), detectImageGenPython: vi.fn(), createImageGenVenv: vi.fn(), listImageModels: vi.fn(async () => []),
}));
vi.mock('../services/apiSystem.js', () => ({ getSettings: vi.fn(async () => ({})), patchSettingsSlice: vi.fn() }));
vi.mock('../services/apiWritersRoom', () => ({ updateWritersRoomWork: vi.fn(() => new Promise(() => {})) }));
vi.mock('../services/apiPipeline.js', () => ({
  PIPELINE_STAGE_LABELS: {}, PIPELINE_STAGE_STATUS_LABEL: {}, PIPELINE_STAGE_STATUS_COLOR: {},
  updatePipelineIssue: vi.fn(), updatePipelineSeason: vi.fn(() => new Promise(() => {})),
}));
vi.mock('../services/apiDigitalTwin.js', () => ({
  getDigitalTwinDocuments: vi.fn(), getDigitalTwinDocument: vi.fn(), updateDigitalTwinDocument: vi.fn(),
  createDigitalTwinDocument: vi.fn(), deleteDigitalTwinDocument: vi.fn(),
}));
vi.mock('../services/socket', async () => {
  const { EventEmitter } = await import('node:events');
  return { default: new EventEmitter() };
});

import PanelDrawer from './storyboards/PanelDrawer';
import FilmPrevizPanel from './film/FilmPrevizPanel';
import FilmReleaseLink from './film/FilmReleaseLink';
import SceneClipSound from './musicVideo/scene/SceneClipSound';
import { PreMusicSound, PreMusicTiming } from './musicVideo/scene/ScenePreMusic';
import SceneGlitches from './musicVideo/scene/SceneGlitches';
import { TimelineAudioLayerPanel } from './musicVideo/shot/ShotTimelineAudioLayers';
import LocalSetupPanel from './settings/LocalSetupPanel';
import ComicScriptStage from './pipeline/stages/ComicScriptStage';
import VolumeCoversPanel from './pipeline/arcCanvas/VolumeCoversPanel';
import SeriesSeverityConfig from './pipeline/editorial/SeriesSeverityConfig';
import { WorldStyleRow } from './writers-room/StoryboardConfigTab';
import ShotClipTimingBar from './shotStudio/ShotClipTimingBar';
import DocumentsTab from './digital-twin/tabs/DocumentsTab';
import { updatePipelineIssue } from '../services/apiPipeline.js';
import { updateWritersRoomWork } from '../services/apiWritersRoom';
import { getDigitalTwinDocument, getDigitalTwinDocuments, updateDigitalTwinDocument } from '../services/apiDigitalTwin.js';

const fieldId = (name) => `field-${name}`;
const never = () => new Promise(() => {});
const layer = { id: 'layer-1', label: 'sky line', startSec: 4, volume: 1, muted: false };
const scene = (sceneId) => ({ sceneId, startSec: 0, endSec: 8 });

function panelDrawer(onPatch) {
  const panel = { id: 'panel-1', seconds: 3, castIds: [], environmentIds: [], objectIds: [], notes: '', action: '', dialogue: '', takes: [], selectedTakeId: null };
  return (
    <MemoryRouter initialEntries={['/storyboards/sb-example/panel/panel-1']}>
      <PanelDrawer open board={{ id: 'sb-example', aspectRatio: '16:9', beats: [] }} found={{ panel, beat: { id: 'beat-1', panels: [panel] }, beatIndex: 0, index: 0 }}
        panelNumber={1} sketchNonce={() => 0} busy={false} onClose={() => {}} handlers={{ onPatch }} />
    </MemoryRouter>
  );
}

const previzShot = { holderId: null, aimId: null, visibleIds: null, blocking: [], camera: [], set: null, viewShotId: null };
const previzPanel = (sceneId, commit) => (
  <FilmPrevizPanel scenes={[{ sceneId }]} stableIds={new Set(['door', 'hall'])} scene={{ sceneId }} previz={{ cast: [], shots: { door: previzShot, hall: previzShot } }}
    catalog={{ status: 'ready', characters: [], places: {}, placeIds: [], placeNames: {}, sets: [] }}
    problems={{ removedShotIds: [], provisionalShotIds: [], unresolvedShotIds: [], missingSets: [], missingViews: [], unresolvedCast: [] }}
    at={0} frameCamera={{ position: [0, 1, 5], target: [0, 1, 0], focalLengthMm: 35 }} commit={commit} available busy={false} />
);

const volumePanel = (script) => (
  <VolumeCoversPanel series={{ id: 's' }} season={{ id: 'v1', number: 1, cover: { script } }} seasons={[]} onSeriesUpdate={() => {}} />
);

// label, the element, what is typed, and how the field is left (blur, or release for a slider).
const fields = [
  ['panel seconds', (save) => panelDrawer(save), 'Seconds (estimate)', '7'],
  ['blocking camera number', (save) => previzPanel('door', save), 'z', '2', { selector: '#film-camera-pos-z' }],
  ['release link', () => <FilmReleaseLink work={{ id: 'w', status: 'complete' }} draft={{ ownerKeyRef: { current: 'w' } }} />, 'Release link', 'https://example.com/film'],
  ['clip sound fade', (save) => <SceneClipSound fieldId={fieldId} scene={{ sceneId: 's', clipSound: { volume: 1, musicLevel: 0.5 } }} onChange={save} />, 'fade in', '2'],
  ['cold open length', (save) => <PreMusicTiming fieldId={fieldId} scene={{ sceneId: 's', preMusic: { durationSec: 4 } }} onChange={save} />, /Length/, '9'],
  ['cold open clip level', (save) => <PreMusicSound fieldId={fieldId} scene={{ sceneId: 's', preMusic: { durationSec: 4, clipVolume: 1 } }} onChange={save} />, /^level/, '1.5'],
  ['cold open sound time', (save) => <PreMusicSound fieldId={fieldId} scene={{ sceneId: 's', preMusic: { durationSec: 4, layers: [{ effect: 'play-button', atSec: 0, volume: 1 }] } }} onChange={save} />, /^at /, '2'],
  ['glitch time', (save) => <SceneGlitches fieldId={fieldId} scene={{ ...scene('s'), glitches: [{ atSec: 1, style: 'light-leak' }] }} onChange={save} />, /^at /, '2'],
  ['glitch strength', (save) => <SceneGlitches fieldId={fieldId} scene={{ ...scene('s'), glitches: [{ atSec: 1, style: 'light-leak' }] }} onChange={save} />, /strength/, '0.5'],
  ['glitch color', (save) => <SceneGlitches fieldId={fieldId} scene={{ ...scene('s'), glitches: [{ atSec: 1, style: 'light-leak' }] }} onChange={save} />, 'Effect 1 leak color', '#000000'],
  ['audio layer name', (save) => <TimelineAudioLayerPanel layer={layer} onChange={save} />, 'Audio layer', 'rain', { selector: 'input' }],
  ['audio layer start', (save) => <TimelineAudioLayerPanel layer={layer} onChange={save} />, 'Starts at (seconds)', '6', { selector: 'input' }],
  ['audio layer gain', (save) => <TimelineAudioLayerPanel layer={layer} onChange={save} />, /^Gain/, '6'],
  ['clip start', (save) => <ShotClipTimingBar startSec={0} onChangeStartSec={save} />, 'Start clip at', '2', { selector: 'input' }],
  ['Python path', (save) => <LocalSetupPanel pythonPath="/usr/bin/python3" onPythonPathChange={save} />, 'Python path', '/opt/python3'],
  ['volume cover script', () => volumePanel('old'), 'Cover script', 'new', { selector: 'textarea:not([placeholder*="back" i])' }],
  ['severity weight', (save) => <SeriesSeverityConfig series={{ id: 'ser-1' }} onSaveField={save} />, 'High', '20', { selector: 'input[type="number"]' }],
  ['style prompt', (save) => <WorldStyleRow value={{ presetId: STYLE_ID.CUSTOM, prompt: 'old', negativePrompt: '' }} presets={[]} onChange={save} />, /Style prompt/, 'new'],
];

beforeEach(() => vi.clearAllMocks());

describe('a value typed right after a field appears', () => {
  it.each(fields)('is kept and saved: %s', async (_name, ui, label, text, options) => {
    const save = vi.fn(never);
    const field = renderAndTypeOnMount(ui(save), label, text, options);
    await act(async () => {});
    expect(field).toHaveValue(field.type === 'number' ? Number(text) : text);
    await act(async () => { fireEvent.blur(field); });
    // These two save through their own API modules, not a callback.
    if (label !== 'Release link' && label !== 'Cover script') expect(save).toHaveBeenCalled();
  });

  it.each(['cover', 'backCover'])('is kept in the comic %s script', async (key) => {
    updatePipelineIssue.mockImplementation(never);
    const issue = { id: 'iss-1', stages: { comicPages: { pages: [], [key]: { script: 'old' } } } };
    const router = createMemoryRouter([{ path: '/', element: <ComicScriptStage issue={issue} series={{ id: 's' }} /> }]);
    const label = key === 'cover' ? /^Cover/ : /^Back cover/;
    const field = renderAndTypeOnMount(<RouterProvider router={router} />, label, 'new', { selector: 'textarea' });
    await act(async () => {});
    expect(field).toHaveValue('new');
    await act(async () => { fireEvent.blur(field); });
    expect(updatePipelineIssue).toHaveBeenCalledWith('iss-1', { stages: { comicPages: { [key]: { script: 'new' } } } }, { silent: true });
  });

  it('is kept and saved on release: document weight', async () => {
    const doc = { id: 'doc-1', title: 'Core Values', category: 'core', enabled: true, weight: 5, content: 'x' };
    getDigitalTwinDocuments.mockResolvedValue([doc]);
    getDigitalTwinDocument.mockResolvedValue(doc);
    updateDigitalTwinDocument.mockImplementation(never);
    renderAndTypeOnMount(<MemoryRouter initialEntries={['/digital-twin/documents?doc=doc-1']}><DocumentsTab onRefresh={() => {}} /></MemoryRouter>, 'Document weight', '8');
    const field = await screen.findByLabelText('Document weight');
    await act(async () => {});
    expect(field).toHaveValue('8');
    await act(async () => { fireEvent.pointerUp(field); });
    expect(updateDigitalTwinDocument).toHaveBeenCalledWith('doc-1', { weight: 8 });
  });
});

describe('Enter pressed twice while the save runs', () => {
  it.each(fields.filter(([name]) => ['panel seconds', 'release link', 'clip sound fade', 'cold open length', 'audio layer name', 'clip start'].includes(name)))('saves once: %s', async (_name, ui, label, text, options) => {
    const save = vi.fn(never);
    render(ui(save));
    const field = screen.getByLabelText(label, options);
    act(() => field.focus());
    fireEvent.change(field, { target: { value: text } });
    await act(async () => { fireEvent.keyDown(field, { key: 'Enter' }); });
    // Focus is in the field, or on the group around it where Space plays; never lost to the page.
    expect(document.activeElement).toBe(field.closest('[tabindex="-1"]') ?? field);
    await act(async () => { field.focus(); fireEvent.keyDown(field, { key: 'Enter' }); });
    expect(save.mock.calls.length + updateWritersRoomWork.mock.calls.length).toBe(1);
  });
});

describe('a field that is not being edited', () => {
  it('shows the value saved elsewhere, including after it was cleared and typed again', () => {
    const save = vi.fn();
    function Host() {
      const [startSec, setStartSec] = useState(1);
      return (
        <>
          <ShotClipTimingBar startSec={startSec} onChangeStartSec={(next) => { save(next); setStartSec(next); }} />
          <button type="button" onClick={() => setStartSec(9)}>Saved elsewhere</button>
        </>
      );
    }
    render(<Host />);
    const field = screen.getByRole('spinbutton', { name: 'Start clip at' });
    fireEvent.change(field, { target: { value: '' } });
    expect(field).toHaveValue(null);
    fireEvent.change(field, { target: { value: '12' } });
    fireEvent.blur(field);
    expect(save).toHaveBeenCalledWith(12);
    fireEvent.click(screen.getByRole('button', { name: 'Saved elsewhere' }));
    expect(field).toHaveValue(9);
  });
});

describe('a picked style preset', () => {
  it('replaces typed text at once, even while that text is still saving', async () => {
    render(<WorldStyleRow value={{ presetId: STYLE_ID.CUSTOM, prompt: 'old', negativePrompt: '' }}
      presets={[{ id: 'noir', label: 'Noir', prompt: 'high contrast', negativePrompt: '' }]} onChange={never} />);
    const prompt = screen.getByLabelText(/Style prompt/);
    fireEvent.change(prompt, { target: { value: 'typed' } });
    await act(async () => { fireEvent.blur(prompt); });
    await act(async () => { fireEvent.change(screen.getByLabelText('Preset'), { target: { value: 'noir' } }); });
    expect(prompt).toHaveValue('high contrast');
  });
});

describe('a save moment', () => {
  it('saves panel seconds when the drawer closes before the field is left', () => {
    const save = vi.fn(never);
    const { unmount } = render(panelDrawer(save));
    fireEvent.change(screen.getByLabelText('Seconds (estimate)'), { target: { value: '7' } });
    expect(save).not.toHaveBeenCalled();
    unmount();
    expect(save).toHaveBeenCalledWith({ seconds: 7 });
  });
});

describe('a draft and another record', () => {
  it.each([
    ['the next shot’s camera', () => previzPanel('door', vi.fn()), () => previzPanel('hall', vi.fn()), 'z', { selector: '#film-camera-pos-z' }, '2', 5],
    ['another series’ weight', () => <SeriesSeverityConfig series={{ id: 'a' }} onSaveField={vi.fn()} />, () => <SeriesSeverityConfig series={{ id: 'b' }} onSaveField={vi.fn()} />, 'High', { selector: 'input[type="number"]' }, '20', 12],
  ])('stays behind: %s', (_name, first, second, label, options, text, saved) => {
    const { rerender } = render(first());
    fireEvent.change(screen.getByLabelText(label, options), { target: { value: text } });
    rerender(second());
    expect(screen.getByLabelText(label, options)).toHaveValue(saved);
  });
});
