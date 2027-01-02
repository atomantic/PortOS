import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from '../../lib/router/index.js';
import ReleaseNativeRenders from './ReleaseNativeRenders.jsx';

const api = vi.hoisted(() => ({ listReleaseNativeRenders: vi.fn(), attachReleaseNativeRender: vi.fn(), createReleaseNativeEdit: vi.fn(), getReleasePortraitDesign: vi.fn().mockResolvedValue(null), startReleasePortraitDesign: vi.fn() }));
vi.mock('../../services/apiImageVideo.js', () => api);

const project = { filmVersion: { canPublish: true, currentRenders: [{ renderHistoryId: 'master', filename: 'master.mp4', timelineId: 'horizontal', width: 1920, height: 1080 }] }, id: 'mp-example', renderHistoryId: 'master', source: { timelineId: 'horizontal', filename: 'master.mp4' }, renderMedia: { width: 1920, height: 1080, durationSec: 100 } };
const portrait = { name: 'Portrait edit', kind: 'native', renderHistoryId: 'portrait', source: { timelineId: 'vertical', filename: 'portrait.mp4', renderedAt: '2026-01-01T00:00:00Z' }, width: 1080, height: 1920, durationSec: 80 };

describe('Release native renders', () => {
  beforeEach(() => { vi.clearAllMocks(); localStorage.clear(); });
  it('creates only an independent edit draft after clicking a format', async () => {
    const updated = { ...project, nativeDrafts: [{ timelineId: 'portrait-draft', orientation: 'vertical' }] };
    api.createReleaseNativeEdit.mockResolvedValue({ project: updated });
    const replaceProject = vi.fn();
    const view = render(<MemoryRouter><ReleaseNativeRenders project={project} replaceProject={replaceProject} /></MemoryRouter>);
    expect(api.createReleaseNativeEdit).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText('Advanced · manual independent timeline edit'));
    fireEvent.click(screen.getByRole('button', { name: 'Create portrait edit' }));
    await waitFor(() => expect(replaceProject).toHaveBeenCalledWith(updated));
    view.rerender(<MemoryRouter><ReleaseNativeRenders project={updated} replaceProject={replaceProject} /></MemoryRouter>);
    expect(await screen.findByRole('link', { name: 'Open portrait edit draft' })).toHaveAttribute('href', '/media/timeline/portrait-draft');
    expect(api.createReleaseNativeEdit).toHaveBeenCalledExactlyOnceWith(project.id, 'vertical', { headers: { 'x-portos-release-render': 'master' } });
  });
  it('previews both exact source files and attaches only after deliberate selection', async () => {
    api.listReleaseNativeRenders.mockResolvedValue([portrait]);
    api.attachReleaseNativeRender.mockResolvedValue({ ...project, nativeRenders: [portrait] });
    const replaceProject = vi.fn();
    render(<MemoryRouter><ReleaseNativeRenders project={project} replaceProject={replaceProject} /></MemoryRouter>);
    expect(screen.getByLabelText(/Original master.*1920/)).toHaveAttribute('src', '/data/videos/master.mp4');
    expect(api.listReleaseNativeRenders).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Find another native render' }));
    await screen.findByRole('option', { name: /Portrait edit/ });
    fireEvent.change(screen.getByLabelText('Finished native render'), { target: { value: 'portrait' } });
    expect(screen.getByLabelText('Candidate native render')).toHaveAttribute('src', '/data/videos/portrait.mp4');
    expect(api.attachReleaseNativeRender).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Attach this exact render' }));
    await waitFor(() => expect(replaceProject).toHaveBeenCalledWith({ ...project, nativeRenders: [portrait] }));
    expect(api.attachReleaseNativeRender).toHaveBeenCalledExactlyOnceWith('mp-example', portrait, { headers: { 'x-portos-release-render': 'master' } });
  });
});
