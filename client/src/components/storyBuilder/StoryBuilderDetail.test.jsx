import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from '../../lib/router/index.js';

// Ratings stay unloaded (a pending read) unless a test sets them.
vi.mock('../../services/apiImageVideo.js', async (importOriginal) => ({
  ...await importOriginal(),
  listMediaAnnotations: vi.fn(() => new Promise(() => {})),
}));
vi.mock('./useStorySessionDetail', () => ({
  RUN_OP_LABEL: {},
  default: () => ({
    steps: [{ id: 'idea', label: 'Idea' }],
    session: { id: 's1', title: 'Example story', steps: {} },
    activeRuns: [], staleSteps: [], stepIds: ['idea'], activeStepId: 'idea', activeIdx: 0,
    activeStep: { id: 'idea', label: 'Idea' }, stepState: {}, lock: { busy: false, toggle: vi.fn() }, isStale: () => false,
    goToStep: vi.fn(), firstUnmetUpstream: () => null, nextBlocked: false, issuesResource: { state: 'ready', error: null }, registerDraftFlush: vi.fn(),
  }),
}));
vi.mock('./StoryStepPanels', () => ({ default: () => <div>Step panel</div> }));
vi.mock('./ProviderModelPicker', () => ({ default: () => <div>Picker</div> }));
vi.mock('../threads/RecordThreadsStrip.jsx', () => ({
  default: ({ kind, id, label }) => <div data-testid="threads-strip">{kind}:{id}:{label}</div>,
}));

import StoryBuilderDetail from './StoryBuilderDetail';

describe('StoryBuilderDetail', () => {
  it('shows the story\'s open Brain threads so Dashboard next steps stay visible', () => {
    render(<MemoryRouter><StoryBuilderDetail storyId="s1" /></MemoryRouter>);
    expect(screen.getByTestId('threads-strip').textContent).toBe('story-builder:s1:Example story');
  });
});
