// Develop look in both editors (#25119): the Film and Music Video Film Look panels send the same
// preview body for the same shot and adopt the same look through their own saves, leaving other
// controls and the shot's other settings alone.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { buildLookPlan } from '../../../../server/lib/film/look/lookDevelopment.js';
import { filmLookPreset } from '../../lib/filmLook.js';
import { normalizeFrame } from '../../../../server/lib/film/filmFrame.js';
import { COOL_EXTERIOR_PALETTE, WARM_INTERIOR_PALETTE } from '../../../../server/lib/film/look/fixtures/lookDevelopmentFixture.js';

vi.mock('../../services/apiFilmStyles.js', () => ({ previewLookDevelopment: vi.fn() }));
vi.mock('./FilmLookControls.jsx', () => ({ default: () => null }));
vi.mock('./FilmLookPreview.jsx', () => ({ default: () => null }));
vi.mock('./LookComparePanel.jsx', () => ({ default: () => null }));
vi.mock('../musicVideo/shot/ShotFilmLook.jsx', () => ({ default: () => null }));
vi.mock('../musicVideo/TemplateEffectsControls.jsx', () => ({ default: () => null }));
vi.mock('../musicVideo/PreviewFilmLook.jsx', () => ({ usePreviewFilmLook: () => [false, vi.fn()] }));
vi.mock('../writers-room/StoryboardConfigTab.jsx', () => ({ WorldStyleRow: () => null }));
vi.mock('../../hooks/useFilmLookPresets.js', () => ({ default: () => ({ presets: [], save: vi.fn(), remove: vi.fn() }) }));
vi.mock('../../hooks/useListResource', () => ({ default: () => ({ state: 'ready', items: [], retry: vi.fn() }) }));
vi.mock('../../services/apiImageVideo', () => ({ listImageStylePresets: vi.fn() }));
vi.mock('../universe/VisionProviderPicker.jsx', () => ({ default: () => null }));

const { previewLookDevelopment } = await import('../../services/apiFilmStyles.js');
const { default: FilmLookStudioPanel } = await import('../film/FilmLookStudioPanel.jsx');
const { default: EditorFilmLookPanel } = await import('../musicVideo/stages/EditorFilmLookPanel.jsx');

const look = filmLookPreset('natural-35mm');
const TAKE = '/data/images/take-interior.png';
const shot = { sceneId: 'shot-3' };

beforeEach(() => {
  vi.clearAllMocks();
  previewLookDevelopment.mockImplementation(async (body) => buildLookPlan({
    mode: body.mode,
    reference: { kind: 'image', label: 'reference-exterior.png', palette: COOL_EXTERIOR_PALETTE },
    source: body.source ? { kind: 'image', label: 'take-interior.png', palette: WARM_INTERIOR_PALETTE } : null,
    manual: body.manual, current: body.current, scope: body.scope,
  }));
});

async function developAndApply(user) {
  await user.click(screen.getByText('Develop look from a reference'));
  await user.type(screen.getByLabelText('Reference file name'), 'reference-exterior.png');
  await user.selectOptions(screen.getByLabelText('Take'), 'shot-3');
  await user.selectOptions(screen.getByLabelText('Apply to'), 'shot');
  await user.click(screen.getByRole('button', { name: 'Preview plan' }));
  const plan = await screen.findByRole('region', { name: 'Look plan' });
  const values = within(plan).getAllByRole('spinbutton').map((input) => input.value);
  await user.click(within(plan).getByRole('button', { name: /^Apply \d+ checked$/ }));
  return { body: previewLookDevelopment.mock.calls[0][0], values };
}

describe('Develop look in Film and Music Video', () => {
  it('previews the same plan and adopts the same shot look through each editor save', async () => {
    const user = userEvent.setup();
    const finishing = {
      available: true, busy: false, revision: 'rev-1', error: null, retry: vi.fn(),
      filmLook: look, frame: normalizeFrame(null), shots: { 'shot-3': { camera: { setupId: 'cam-a' } } },
      setFilmLookLocal: vi.fn(), saveFilmLook: vi.fn(), saveFrame: vi.fn(), patchShot: vi.fn(),
    };
    const film = render(
      <FilmLookStudioPanel project={{ scenes: [shot] }} shot={shot} posters={new Map([['shot-3', TAKE]])} finishing={finishing} imageStyle={null} onStyleChange={vi.fn()} />,
    );
    const fromFilm = await developAndApply(user);
    expect(finishing.saveFilmLook).not.toHaveBeenCalled();
    const [[filmShot, filmPatch]] = finishing.patchShot.mock.calls;
    expect(filmShot).toBe('shot-3');
    expect(Object.keys(filmPatch)).toEqual(['filmLook']);
    film.unmount();
    previewLookDevelopment.mockClear();

    const onEditShot = vi.fn();
    const onSave = vi.fn();
    const scene = { sceneId: 'shot-3', imageFile: 'take-interior.png' };
    render(
      <EditorFilmLookPanel project={{ scenes: [scene], filmLook: look, updatedAt: '2026-01-01T00:00:00.000Z' }} playheadScene={scene}
        posters={new Map([['shot-3', TAKE]])} shotName={() => 'shot-3'} onEditLocal={vi.fn()} onSave={onSave} onEditShot={onEditShot} />,
    );
    const fromVideo = await developAndApply(user);
    expect(onSave).not.toHaveBeenCalled();
    const [[videoShot, videoPatch]] = onEditShot.mock.calls;

    // Each editor names its shots its own way; the label is display text, not part of the plan's input.
    const unlabeled = ({ source: { label: _label, ...source }, ...body }) => ({ ...body, source });
    expect(unlabeled(fromVideo.body)).toEqual(unlabeled(fromFilm.body));
    expect(fromVideo.values).toEqual(fromFilm.values);
    expect(videoShot).toBe(filmShot);
    expect(videoPatch).toEqual(filmPatch);
  });
});
