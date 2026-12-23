import { vi } from 'vitest';
import { fireEvent, screen, within } from '@testing-library/react';
import { GROK_VIDEO_DURATIONS } from '../../../lib/grokVideoClip.js';

vi.mock('../../../services/apiRunwayCatalog.js', async (importOriginal) => ({ ...await importOriginal(), loadRunwayCatalog: vi.fn().mockResolvedValue(undefined) }));

// The practice link reads feature and POST state of its own; its suite covers when it shows.
vi.mock('../../meatspace/post/RenderPracticeOffer.jsx', () => ({ default: () => <i data-testid="practice-offer" /> }));
vi.mock('../../../hooks/useFilmLookPresets.js', () => ({ default: () => ({ presets: [], loaded: true, save: vi.fn(), remove: vi.fn() }) }));

vi.mock('../../../hooks/useVideoFileSrc.js', () => ({ useVideoFileSrc: vi.fn(() => ({})) }));

vi.mock('../../../services/apiMusicVideo.js', async (importOriginal) => ({ ...(await importOriginal()), getMusicVideoMediaPool: vi.fn(async () => ({ items: [] })) }));

vi.mock('../../../services/apiImageVideo.js', async (importOriginal) => ({
  ...(await importOriginal()), getVideoHistoryItem: vi.fn(async () => null), getUpscalePlan: vi.fn(async () => ({})), upscaleVideo: vi.fn(), getVideoErasePlan: vi.fn(async () => ({ plan: { method: 'fal-void', falModelId: 'fal-ai/void-video-inpainting', source: { width: 1264, height: 720, fps: 24, frameCount: 145, durationSec: 6.04 }, segment: { startSec: 0, endSec: 6.04, durationSec: 6.04, startFrame: 0, frameCount: 145, totalFrames: 145, isPartial: false }, estimatedCostUsd: 0.15, ready: true, blocker: null } })), eraseVideo: vi.fn(), previewImagePrompt: vi.fn(async (body) => ({ sentPrompt: body.prompt, promptAdditions: [] })), previewVideoPrompt: vi.fn(async () => ({ backend: 'grok', sentPrompt: 'Cast reference preview', promptAdditions: [] })),
}));

vi.mock('../../../services/apiMediaJobs.js', async (importOriginal) => ({ ...(await importOriginal()), cancelMediaJob: vi.fn(async () => ({ ok: true })) }));

vi.mock('../../../services/apiTracks.js', async (importOriginal) => ({ ...(await importOriginal()), listTrackSummaries: vi.fn(async () => []) }));

const GROK_MAX = GROK_VIDEO_DURATIONS.at(-1);

// The editor shows the still or the clip, one at a time.
const show = (name) => fireEvent.click(within(screen.getByRole('tablist', { name: 'Show' })).getByRole('tab', { name }));

// getByLabelText also matches the hidden tab, so a clip "Render on" stays inside its section.
const clipRenderOn = () => within(screen.getByRole('region', { name: 'Render', hidden: true })).getByLabelText('Render on');

export {
  GROK_MAX,
  clipRenderOn,
  show,
};
