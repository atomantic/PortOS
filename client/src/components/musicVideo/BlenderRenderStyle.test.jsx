// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';

vi.mock('../../services/apiMusicVideo.js', () => ({ getMusicVideoShotRenders: vi.fn(), updateMusicVideoProject: vi.fn() }));
// The panels themselves have their own suites; this one pins which of them a render style mounts.
vi.mock('./BlenderFilmPanel.jsx', () => ({ default: () => <div data-testid="blender-film" />, }));
vi.mock('./FilmLookPanel.jsx', () => ({ default: () => <div data-testid="film-look" /> }));
vi.mock('./TypographyPanel.jsx', () => ({ default: () => <div data-testid="typography" /> }));

import CompositionPanel from './CompositionPanel.jsx';
import { GenerationActions, RenderFinalButton, RenderStyleSelect } from './ProjectActionGroups.jsx';
import { RENDER_STYLES, RENDER_STYLE_HELP, renderStyleLabel } from './compositionDraft.js';
import { blenderFilmProject } from '../../test/blenderFilmFixture.js';

const board = (project) => ({
  project, locked: false, audioUrl: null, renderJob: { active: false }, activeSceneId: null,
  openSettings: vi.fn(), goToStage: vi.fn(), editProjectLocal: vi.fn(), saveProjectFields: vi.fn(), saveCompositionGrade: vi.fn(), replaceProject: vi.fn(),
});

beforeEach(() => { vi.clearAllMocks(); });

describe('Blender film render style', () => {
  it('is offered beside the other styles, with its own help line', () => {
    expect(RENDER_STYLES.map(([value]) => value)).toEqual(['concat', 'composed', 'code', 'document', 'eidoverse', 'blender']);
    expect(renderStyleLabel('blender')).toBe('Blender film');
    // Every style explains itself beside the picker.
    for (const [value] of RENDER_STYLES) expect(RENDER_STYLE_HELP[value]).toBeTruthy();
    const onRenderStyle = vi.fn();
    render(<RenderStyleSelect project={blenderFilmProject({ composition: { mode: 'concat' } })} onRenderStyle={onRenderStyle} />);
    fireEvent.change(screen.getByLabelText('Render style'), { target: { value: 'blender' } });
    expect(onRenderStyle).toHaveBeenCalledWith('blender');
  });

  it('leads the composition with the film panel, keeps Film look, and drops typography and the draft-excerpt hint', async () => {
    const view = render(<CompositionPanel board={board(blenderFilmProject())} />);
    // The film panel is a lazy chunk, fetched only for this render style.
    expect(await screen.findByTestId('blender-film')).toBeInTheDocument();
    // The finishing pass still runs over a Blender film's final render, and the panel links here.
    expect(document.getElementById('mv-film-look')).toContainElement(screen.getByTestId('film-look'));
    expect(screen.queryByTestId('typography')).toBeNull();
    // No grade is stored on this film, so the grade panel is a pointer to Film look.
    expect(screen.queryByRole('region', { name: 'Render grade' })).toBeNull();
    expect(screen.getByText(/Film look below/)).toBeInTheDocument();
    expect(screen.queryByText(/No live preview for this style/)).toBeNull();
    expect(screen.getByText('Blender film')).toBeInTheDocument();

    view.rerender(<CompositionPanel board={board(blenderFilmProject({ composition: { mode: 'composed', textCues: [] } }))} />);
    expect(screen.queryByTestId('blender-film')).toBeNull();
    expect(screen.getByTestId('film-look')).toBeInTheDocument();
    expect(screen.getByTestId('typography')).toBeInTheDocument();
  });

  it('renders the final only once every shot has a current final render, and leaves the call to the server while that is unknown', () => {
    const renderJob = { start: vi.fn(), active: false };
    const readiness = { readyForProduction: true };
    const project = blenderFilmProject();
    const view = render(<RenderFinalButton project={{ ...project, blenderShots: { total: 80, finalReady: 78, ready: false } }} renderJob={renderJob} readiness={readiness} />);
    expect(screen.getByRole('button', { name: 'Render final' })).toBeDisabled();
    expect(screen.getByText('Render every shot at final quality in Blender film first (78 of 80 ready)')).toBeInTheDocument();

    view.rerender(<RenderFinalButton project={{ ...project, blenderShots: { total: 0, finalReady: 0, ready: false } }} renderJob={renderJob} readiness={readiness} />);
    expect(screen.getByText('Sync the shots from the film scripts in Blender film first')).toBeInTheDocument();

    view.rerender(<RenderFinalButton project={{ ...project, blenderShots: { total: 80, finalReady: 80, ready: true } }} renderJob={renderJob} readiness={readiness} />);
    fireEvent.click(screen.getByRole('button', { name: 'Render final' }));
    expect(renderJob.start).toHaveBeenCalledWith('mv-test');

    // A record without the server's count: the server's own check decides, so the button is not held shut on a guess.
    view.rerender(<RenderFinalButton project={project} renderJob={renderJob} readiness={readiness} />);
    expect(screen.getByRole('button', { name: 'Render final' })).toBeEnabled();
    // The approvals gate still applies.
    view.rerender(<RenderFinalButton project={{ ...project, blenderShots: { total: 80, finalReady: 80, ready: true } }} renderJob={renderJob} readiness={{ readyForProduction: false }} />);
    expect(screen.getByRole('button', { name: 'Render final' })).toBeDisabled();
  });

  it('holds render-failure repairs during the project save lock', async () => {
    const current = board(blenderFilmProject());
    current.onPatchShots = vi.fn(async () => {});
    current.renderJob.failure = { projectId: 'mv-test', message: 'The clip is too short.', code: 'INSUFFICIENT_CLIP_COVERAGE', context: { shortfalls: [{ sceneId: 'scene-s010' }] } };
    const { rerender } = render(<CompositionPanel board={{ ...current, locked: true }} />);
    expect(screen.getByRole('button', { name: 'Hold the last frame on it' })).toBeDisabled();
    rerender(<CompositionPanel board={current} />);
    const repair = screen.getByRole('button', { name: 'Hold the last frame on it' });
    expect(repair).toBeEnabled();
    fireEvent.click(repair);
    expect(current.onPatchShots).toHaveBeenCalledWith(['scene-s010'], { holdLastFrame: true }, 'Holding the last frame on 1 shot');
    await act(async () => {});
  });

  it('does not offer footage generation for mirrored Blender shots', () => {
    const project = blenderFilmProject({ scenes: [{ sceneId: 'scene-s010', order: 0, prompt: 'The stage wakes up.', visualLayer: 'code' }] });
    const sceneMedia = { genScenes: {}, genVideoScenes: {}, planMissingFrames: vi.fn(() => []), planMissingVideos: vi.fn(() => ({ pending: [] })), frameBatch: { state: null }, videoBatch: { state: null } };
    render(<GenerationActions project={project} videoSettings={{ settings: {}, framePinSaving: false, saving: false }} sceneMedia={sceneMedia} />);
    for (const button of screen.getAllByRole('button')) {
      expect(button).toBeDisabled();
      expect(button).toHaveAttribute('title', 'This render style draws its own scene and does not generate footage');
    }
  });
});
