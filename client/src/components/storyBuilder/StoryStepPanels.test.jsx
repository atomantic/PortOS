import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { MemoryRouter } from '../../lib/router/index.js';
import StepPanel from './StoryStepPanels.jsx';

vi.mock('./useStoryStepRuns.jsx', () => ({
  useStoryStepRun: () => ({ start: vi.fn(), busy: false, phase: null, op: null }),
}));
vi.mock('../ui/Toast');

const baseProps = {
  session: { id: 'ss-1', title: 'Test Story', seedIdea: 'A spark', seriesId: 'ser-1', universeId: 'u-1' },
  universe: { id: 'u-1', logline: '' },
  series: { id: 'ser-1', arc: {} },
  issuesState: 'ready',
  issuesError: null,
  retryIssues: vi.fn(),
  universeRead: { state: 'ready', error: null },
  retryUniverse: vi.fn(),
  seriesRead: { state: 'ready', error: null },
  retrySeries: vi.fn(),
  stepId: 'idea',
  locked: false,
  onChanged: vi.fn(),
  onSeriesUpdate: vi.fn(),
  onIssuesUpdate: vi.fn(),
  onFlushPending: vi.fn(),
  onRegisterDraftFlush: vi.fn(),
  onUniverseCharRef: vi.fn(),
  onSessionFields: vi.fn(),
  onUniverseUpdate: vi.fn(),
};

describe('StoryStepPanels issuesHaveContent', () => {
  it('enables Backfill when a summary item reports hasTextContent: true', () => {
    render(
      <MemoryRouter>
        <StepPanel {...baseProps} issues={[{ id: 'iss-1', hasTextContent: true }]} />
      </MemoryRouter>,
    );
    expect(screen.getByRole('button', { name: 'Backfill from existing issues' })).toBeInTheDocument();
  });

  it('hides Backfill when summary items all report hasTextContent: false', () => {
    render(
      <MemoryRouter>
        <StepPanel
          {...baseProps}
          issues={[
            { id: 'iss-1', hasTextContent: false },
            { id: 'iss-2', hasTextContent: false },
          ]}
        />
      </MemoryRouter>,
    );
    expect(screen.queryByRole('button', { name: 'Backfill from existing issues' })).not.toBeInTheDocument();
  });

  it('falls back to stages when full issue records are present (including mixed arrays)', () => {
    render(
      <MemoryRouter>
        <StepPanel
          {...baseProps}
          issues={[
            { id: 'iss-1', hasTextContent: false },
            { id: 'iss-2', stages: { prose: { output: 'Chapter 1 text' } } },
          ]}
        />
      </MemoryRouter>,
    );
    expect(screen.getByRole('button', { name: 'Backfill from existing issues' })).toBeInTheDocument();
  });

  it('hides Backfill when full issue records only contain whitespace in text stages', () => {
    render(
      <MemoryRouter>
        <StepPanel
          {...baseProps}
          issues={[
            { id: 'iss-1', stages: { idea: { input: '  \n\t ', output: '' } } },
          ]}
        />
      </MemoryRouter>,
    );
    expect(screen.queryByRole('button', { name: 'Backfill from existing issues' })).not.toBeInTheDocument();
  });
});
