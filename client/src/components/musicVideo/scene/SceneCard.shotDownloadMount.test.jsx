import { beforeEach, describe, expect, it, vi, beforeAll } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { useEffect } from 'react';
const shotDownloadMounts = vi.hoisted(() => ({ count: 0 }));
vi.mock('../shot/ShotDownload.jsx', () => ({
  default: () => {
    useEffect(() => { shotDownloadMounts.count += 1; }, []);
    return <span data-testid="shot-download" />;
  },
}));
vi.mock('../../../services/apiRunwayCatalog.js', async (importOriginal) => ({ ...await importOriginal(), loadRunwayCatalog: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../../../hooks/useFilmLookPresets.js', () => ({ default: () => ({ presets: [], loaded: true, save: vi.fn(), remove: vi.fn() }) }));
vi.mock('../../../hooks/useVideoFileSrc.js', () => ({ useVideoFileSrc: vi.fn(() => ({})) }));
vi.mock('../../../services/apiMusicVideo.js', async (importOriginal) => ({ ...(await importOriginal()), getMusicVideoMediaPool: vi.fn(async () => ({ items: [] })) }));
vi.mock('../../../services/apiImageVideo.js', async (importOriginal) => ({
  ...(await importOriginal()), getVideoHistoryItem: vi.fn(async () => null), getUpscalePlan: vi.fn(async () => ({})), upscaleVideo: vi.fn(), previewImagePrompt: vi.fn(async (body) => ({ sentPrompt: body.prompt, promptAdditions: [] })), previewVideoPrompt: vi.fn(async () => ({ backend: 'grok', sentPrompt: 'Preview', promptAdditions: [] })),
}));
vi.mock('../../../services/apiMediaJobs.js', async (importOriginal) => ({ ...(await importOriginal()), cancelMediaJob: vi.fn(async () => ({ ok: true })) }));
vi.mock('../../../services/apiTracks.js', async (importOriginal) => ({ ...(await importOriginal()), listTrackSummaries: vi.fn(async () => []) }));
import SceneCard from './SceneCard.jsx';
import { warmSceneCard } from '../../../test/sceneCardTestWarmup.jsx';
beforeAll(warmSceneCard, 30000);

const show = (name) => fireEvent.click(within(screen.getByRole('tablist', { name: 'Show' })).getByRole('tab', { name }));

describe('SceneCard ShotDownload keying', () => {
  beforeEach(() => { localStorage.clear(); shotDownloadMounts.count = 0; });

  const baseScene = { sceneId: 's1', order: 0, startSec: 0, endSec: 4, referenceImageId: 'frame.png', videoHistoryId: 'clip', takes: [] };
  const otherScene = { sceneId: 's2', order: 1, startSec: 4, endSec: 8, prompt: 'Other shot' };
  const actions = { onGenerateEndFrame: vi.fn(), onReviewTake: vi.fn(), onSelectTake: vi.fn(), onMoveTake: vi.fn(), onEditLocal: vi.fn(), onSave: vi.fn() };
  const project = { id: 'mv-1', trackId: 'track-1', audioRevision: 1, treatment: { brief: { aspectRatio: '16:9' } }, scenes: [baseScene, otherScene] };
  const card = (proj, scene = baseScene) => <SceneCard scene={scene} project={proj} position={{ index: 0 }} actions={actions} />;

  it('keeps ShotDownload mounted when an unrelated scene changes', () => {
    const { rerender } = render(card(project));
    show('Clip');
    expect(screen.getByTestId('shot-download')).toBeTruthy();
    const mountsBefore = shotDownloadMounts.count;
    rerender(card({ ...project, scenes: [baseScene, { ...otherScene, prompt: 'Edited elsewhere' }] }));
    expect(shotDownloadMounts.count).toBe(mountsBefore);
  });

  it('remounts ShotDownload when the download basis changes', () => {
    const { rerender } = render(card(project));
    show('Clip');
    const mountsBefore = shotDownloadMounts.count;
    rerender(card({ ...project, audioRevision: 2 }));
    expect(shotDownloadMounts.count).toBe(mountsBefore + 1);
  });
});
