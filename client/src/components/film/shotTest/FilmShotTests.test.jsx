import { describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { getVideoGenModelContext } from '../../../services/apiImageVideo';
import FilmShotTests from './FilmShotTests.jsx';
import { previewFilmShotTest } from '../../../services/apiFilm';

vi.mock('../../../services/apiImageVideo', () => ({ getVideoGenModelContext: vi.fn(async () => ({ usableBackends: ['local', 'grok', 'gemini'], models: [{ id: 'local-1', supportedModes: ['image'] }] })) }));
vi.mock('../../../services/apiFilm', () => ({
  listFilmShotTests: vi.fn(async () => ({ tests: [] })), suggestFilmShotTest: vi.fn(), recordFilmShotTest: vi.fn(), submitFilmShotTest: vi.fn(),
  previewFilmShotTest: vi.fn(async () => ({
    route: 'clip', routeWhy: 'Motion needs a clip.', seconds: 4, estimateUsd: 1, unpriced: 0, evidenceFor: 'production-model', blockers: [], dependents: [],
    fallback: 'If inconclusive, re-test.', reusable: null, spec: { requirements: [{ id: 'handoff', kind: 'motion', text: 'The handoff is visible.' }] },
  })),
}));

const SCENES = [{ sceneId: 'S1', takes: [] }];
const at = (finishingRevision) => ({ id: 'wr-draft-example', contentHash: 'example-hash', finishing: { revision: finishingRevision } });

describe('FilmShotTests', () => {
  it('reads the renderer list only when the test panel is opened', async () => {
    await act(async () => { render(<FilmShotTests workId="work-1" revision={at('r1')} scenes={SCENES} />); });
    expect(getVideoGenModelContext).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Test this shot first' }));
    expect(await screen.findByRole('option', { name: 'Grok' })).toBeInTheDocument();
    expect(getVideoGenModelContext).toHaveBeenCalledTimes(1);
  });

  it('sends the previewed finishing and drops the plan once a finishing save changes it', async () => {
    const view = render(<FilmShotTests workId="work-1" revision={at('r1')} scenes={SCENES} />);
    fireEvent.click(screen.getByRole('button', { name: 'Test this shot first' }));
    fireEvent.change(screen.getByLabelText('Shot'), { target: { value: 'S1' } });
    fireEvent.change(screen.getByLabelText('What must be visible or audible'), { target: { value: 'The handoff.' } });
    fireEvent.click(screen.getByRole('button', { name: 'Preview plan' }));
    await screen.findByRole('button', { name: 'Run test' });
    expect(previewFilmShotTest.mock.calls[0][1]).toMatchObject({ expectedFinishingRevision: 'r1' });
    view.rerender(<FilmShotTests workId="work-1" revision={at('r2')} scenes={SCENES} />);
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Run test' })).not.toBeInTheDocument());
  });
});
