import { describe, it, expect, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from '../../lib/router/index.js';
import { setMediaAnnotation } from '../../services/apiImageVideo.js';
import { storySessionAnnotationKey } from '../../lib/creativeAnnotationKeys.js';

// Ratings stay unloaded (a pending read) unless a test sets them.
vi.mock('../../services/apiImageVideo.js', async (importOriginal) => ({
  ...await importOriginal(),
  listMediaAnnotations: vi.fn(() => new Promise(() => {})),
  setMediaAnnotation: vi.fn(async () => ({})),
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

  it('places the story rating below the step panel, outside the header, with its label', () => {
    render(<MemoryRouter><StoryBuilderDetail storyId="s1" /></MemoryRouter>);
    const rating = screen.getByRole('button', { name: 'Good, Example story' });
    expect(rating.closest('header')).toBeNull();
    const panel = screen.getByText('Step panel');
    expect(panel.compareDocumentPosition(rating) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('saves a good rating for the story from its page', async () => {
    render(<MemoryRouter><StoryBuilderDetail storyId="s1" /></MemoryRouter>);
    fireEvent.click(screen.getByRole('button', { name: 'Good, Example story' }));
    await waitFor(() => expect(setMediaAnnotation).toHaveBeenCalledWith(storySessionAnnotationKey('s1'), { rating: 'good' }, { silent: true }));
  });
});
