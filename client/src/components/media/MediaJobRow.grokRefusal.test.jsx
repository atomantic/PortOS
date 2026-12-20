import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from '../../lib/router/index.js';
import JobRow from './MediaJobRow.jsx';

const failed = (extra = {}) => ({
  id: 'j1', kind: 'video', status: 'failed', error: 'refused', params: { mode: 'grok', prompt: 'p' },
  origin: { app: 'music-video', projectId: 'p1', sceneId: 's1' }, ...extra,
});
const mount = (job) => render(<MemoryRouter><JobRow job={job} onRetry={vi.fn()} onDelete={vi.fn()} /></MemoryRouter>);

describe('JobRow for a refused Grok clip', () => {
  it('offers the board instead of Retry', () => {
    mount(failed({ errorCode: 'GROK_MEDIA_OUTPUT_UNAVAILABLE' }));
    expect(screen.getByRole('link', { name: 'Render from the board' })).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Choose another route' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /^retry$/i })).toBeNull();
  });
  it('keeps Retry for other failures', () => {
    mount(failed());
    expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy();
    expect(screen.queryByRole('link', { name: 'Render from the board' })).toBeNull();
  });
});
