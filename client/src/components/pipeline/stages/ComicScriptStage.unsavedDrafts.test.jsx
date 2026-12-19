import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, within, act } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { createMemoryRouter, RouterProvider, Link } from '../../../lib/router/index.js';

vi.mock('../../../services/apiPipeline.js', () => ({
  PIPELINE_STAGE_LABELS: { comicScript: 'Comic Script' },
  PIPELINE_STAGE_STATUS_LABEL: { empty: 'Empty', ready: 'Ready' },
  PIPELINE_STAGE_STATUS_COLOR: {},
  fetchComicPdf: vi.fn(),
  generatePipelineStage: vi.fn(),
  extractPipelineComicPages: vi.fn(),
  generatePipelineComicPage: vi.fn(),
  generatePipelineComicCover: vi.fn(),
  generatePipelineComicBackCover: vi.fn(),
  generatePipelineComicCoverConcepts: vi.fn(),
  updatePipelineComicPage: vi.fn(),
  refinePipelineComicPageRender: vi.fn(),
  updatePipelineIssue: vi.fn(),
}));
vi.mock('../../../services/apiSystem', () => ({
  getSettings: vi.fn(async () => ({})),
  patchSettingsSlice: vi.fn(),
}));
vi.mock('../../../services/apiImageVideo', () => ({ listImageModels: vi.fn(async () => []) }));
vi.mock('../../ui/Toast');

import ComicScriptStage from './ComicScriptStage';
import { generatePipelineStage, updatePipelineIssue } from '../../../services/apiPipeline.js';

const page = (n) => ({ rawText: `## Page ${n}\n\nbody ${n}`, panels: [] });
const makeIssue = (pages) => ({
  id: 'iss-1',
  stages: {
    comicScript: { status: 'ready', output: 'script' },
    comicPages: { pages, cover: { script: 'Cover' } },
  },
});

// Holds the issue in state so onStageUpdate lifts deletes back in, like the page does.
function Harness({ initial }) {
  const [issue, setIssue] = useState(initial);
  return (
    <>
      <Link to="/elsewhere">Leave</Link>
      <ComicScriptStage
        issue={issue}
        series={{ id: 's' }}
        onStageUpdate={(id, stage) => setIssue((i) => ({ ...i, stages: { ...i.stages, [id]: stage } }))}
      />
    </>
  );
}

const renderStage = (pages = [page(1), page(2)]) => {
  const router = createMemoryRouter([
    { path: '/issue', element: <Harness initial={makeIssue(pages)} /> },
    { path: '/elsewhere', element: <div>Elsewhere</div> },
  ], { initialEntries: ['/issue'] });
  render(<RouterProvider router={router} />);
  return router;
};

const drafts = () => screen.getAllByRole('textbox', { name: 'Script draft' });

describe('ComicScriptStage unsaved drafts', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    updatePipelineIssue.mockResolvedValue({ stages: { comicPages: { pages: [], cover: { script: 'Cover x' } } } });
  });

  it('parks navigation on an edited page and Discard restores the saved text', async () => {
    const router = renderStage();
    await act(async () => { await Promise.resolve(); });
    await userEvent.type(drafts()[0], ' more');
    await userEvent.click(screen.getByText('Leave'));
    expect(router.state.location.pathname).toBe('/issue');
    expect(screen.getByText('Discard your unsaved comic script edits?')).toBeInTheDocument();
    await userEvent.click(screen.getByText('Discard'));
    expect(router.state.location.pathname).toBe('/elsewhere');
  });

  it('parks navigation on an edited cover concept', async () => {
    // The blur-save the click triggers is still in flight, so the draft is unsaved when the navigation lands.
    updatePipelineIssue.mockReturnValue(new Promise(() => {}));
    const router = renderStage();
    await act(async () => { await Promise.resolve(); });
    await userEvent.type(screen.getByRole('textbox', { name: 'Cover concept' }), ' x');
    await userEvent.click(screen.getByText('Leave'));
    expect(router.state.location.pathname).toBe('/issue');
    await userEvent.click(screen.getByText('Keep editing'));
    expect(screen.getByRole('textbox', { name: 'Cover concept' })).toHaveValue('Cover x');
  });

  it('asks before Re-generate pages overwrites unsaved edits', async () => {
    renderStage();
    await act(async () => { await Promise.resolve(); });
    await userEvent.type(drafts()[1], ' more');
    await userEvent.click(screen.getByRole('button', { name: /Re-generate pages/ }));
    expect(generatePipelineStage).not.toHaveBeenCalled();
    expect(screen.getByText(/Re-generating replaces every page script/)).toBeInTheDocument();
    await userEvent.click(screen.getByText('Keep editing'));
    expect(generatePipelineStage).not.toHaveBeenCalled();
    expect(drafts()[1]).toHaveValue('## Page 2\n\nbody 2 more');
  });

  it('keeps a sibling page unsaved draft when an earlier page is deleted', async () => {
    updatePipelineIssue.mockImplementation(async (_id, body) => ({
      stages: { comicPages: { pages: body.stages.comicPages.pages, cover: { script: 'Cover' } } },
    }));
    renderStage();
    await act(async () => { await Promise.resolve(); });
    await userEvent.type(drafts()[1], ' keepme');
    await userEvent.click(screen.getByRole('button', { name: 'Delete page 1' }));
    await userEvent.click(within(screen.getByRole('group', { name: 'Confirm delete page 1' })).getByText('Delete'));
    await screen.findByText('1 page');
    expect(drafts()).toHaveLength(1);
    expect(drafts()[0]).toHaveValue('## Page 2\n\nbody 2 keepme');
  });
});
