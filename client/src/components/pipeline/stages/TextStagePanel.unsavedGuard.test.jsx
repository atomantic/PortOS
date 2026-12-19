import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createMemoryRouter, RouterProvider, Link } from '../../../lib/router/index.js';

vi.mock('../../../services/apiPipeline.js', () => ({
  generatePipelineStage: vi.fn(),
  getPipelineStageRecovery: vi.fn(async () => ({ recoverable: false, ownership: 'local', live: true })),
  recoverPipelineStage: vi.fn(),
  updatePipelineIssue: vi.fn(),
  restorePipelineStageVersion: vi.fn(),
  pipelineStageProgressUrl: () => '/progress',
  PIPELINE_STAGE_LABELS: { idea: 'Idea', prose: 'Prose' },
  PIPELINE_TEXT_STAGES: ['idea', 'prose'],
  PIPELINE_DEFAULT_FORWARD_SOURCE: {},
  PIPELINE_STAGE_STATUS_LABEL: { ready: 'Ready' },
  PIPELINE_STAGE_STATUS_COLOR: {},
}));
vi.mock('../../ui/Toast');

import TextStagePanel from './TextStagePanel';

const issue = { id: 'iss-1', stages: { idea: { status: 'ready', input: '', output: 'Saved idea', runHistory: [] } } };

const renderPanel = () => {
  const router = createMemoryRouter([
    {
      path: '/issue/idea',
      element: (
        <>
          <Link to="/issue/prose">Prose tab</Link>
          <TextStagePanel issue={issue} stageId="idea" onStageUpdate={() => {}} />
        </>
      ),
    },
    { path: '/issue/prose', element: <div>Prose stage</div> },
  ], { initialEntries: ['/issue/idea'] });
  render(<RouterProvider router={router} />);
  return router;
};

describe('TextStagePanel unsaved-edit guard', () => {
  beforeEach(() => vi.clearAllMocks());

  it('navigates freely while the editor is clean', async () => {
    const router = renderPanel();
    await userEvent.click(screen.getByText('Prose tab'));
    expect(router.state.location.pathname).toBe('/issue/prose');
  });

  it('parks navigation on unsaved edits; Keep editing retains the text', async () => {
    const router = renderPanel();
    const box = screen.getByRole('textbox', { name: /output/i });
    await userEvent.type(box, ' plus edits');
    await userEvent.click(screen.getByText('Prose tab'));
    expect(screen.getByText('Discard your unsaved Idea edits?')).toBeInTheDocument();
    expect(router.state.location.pathname).toBe('/issue/idea');
    await userEvent.click(screen.getByText('Keep editing'));
    expect(screen.queryByText('Discard your unsaved Idea edits?')).toBeNull();
    expect(box).toHaveValue('Saved idea plus edits');
  });

  it('Discard resets the drafts and completes the navigation', async () => {
    const router = renderPanel();
    await userEvent.type(screen.getByRole('textbox', { name: /output/i }), ' plus edits');
    await userEvent.click(screen.getByText('Prose tab'));
    await userEvent.click(screen.getByText('Discard'));
    expect(router.state.location.pathname).toBe('/issue/prose');
  });
});
