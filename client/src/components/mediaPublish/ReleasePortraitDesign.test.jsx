import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import ReleasePortraitDesign from './ReleasePortraitDesign.jsx';

const api = vi.hoisted(() => ({ getReleasePortraitDesign: vi.fn(), startReleasePortraitDesign: vi.fn(), attachReleaseNativeRender: vi.fn() }));
vi.mock('../../services/apiImageVideo.js', () => api);
vi.mock('../../hooks/useProviderModels.js', () => ({ default: () => ({
  providers: [{ id: 'vision', enabled: true, imageReview: true }], selectedProviderId: 'vision',
  selectedModel: 'exact-model', availableModels: ['exact-model'], setSelectedProviderId: vi.fn(), setSelectedModel: vi.fn()
}) }));
vi.mock('../ProviderModelSelector.jsx', () => ({ default: ({ onEffortChange }) => <button type="button" onClick={() => onEffortChange('max')}>Max effort</button> }));
vi.mock('../imageGen/GalleryImagePicker.jsx', () => ({ default: ({ open, onSelect }) => open ? <button type="button" onClick={() => onSelect({ filename: 'art.png' })}>Select test image</button> : null }));

const project = { id: 'mp-example', renderHistoryId: 'master', filmVersion: { canPublish: true }, renderMedia: { width: 960, height: 720 } };
const portrait = { kind: 'designed-portrait', renderHistoryId: 'designed', source: { filename: 'designed.mp4', timelineId: 'horizontal' } };
const ready = { status: 'ready', sourceRenderHistoryId: 'master', render: portrait };

describe('Designed Film portrait', () => {
  beforeEach(() => { vi.resetAllMocks(); api.getReleasePortraitDesign.mockResolvedValue(null); });
  it('selects a pinned provider and editable brief, renders and previews, attaches only explicitly', async () => {
    const replaceProject = vi.fn();
    api.startReleasePortraitDesign.mockImplementation(async () => { api.getReleasePortraitDesign.mockResolvedValue(ready); });
    api.attachReleaseNativeRender.mockResolvedValue({ ...project, nativeRenders: [portrait] });
    render(<ReleasePortraitDesign project={project} replaceProject={replaceProject} />);
    fireEvent.click(screen.getByRole('button', { name: 'Design portrait with agent' }));
    expect(screen.getByLabelText('Design brief').value).toContain('Preserve the entire finished film');
    fireEvent.change(screen.getByLabelText('Design brief'), { target: { value: 'Use restrained graphics' } });
    fireEvent.click(screen.getByRole('button', { name: 'Max effort' }));
    fireEvent.click(screen.getByRole('button', { name: 'Start design and render' }));
    await screen.findByText('Verified portrait ready for review');
    expect(api.startReleasePortraitDesign).toHaveBeenCalledExactlyOnceWith('mp-example',
      { brief: 'Use restrained graphics', providerId: 'vision', model: 'exact-model', effort: 'max' },
      { headers: { 'x-portos-release-render': 'master' }, silent: true });
    expect(screen.getByLabelText('Designed portrait preview')).toHaveAttribute('src', '/data/videos/designed.mp4');
    expect(api.attachReleaseNativeRender).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Attach reviewed portrait to release' }));
    await waitFor(() => expect(replaceProject).toHaveBeenCalledWith({ ...project, nativeRenders: [portrait] }));
    expect(api.attachReleaseNativeRender).toHaveBeenCalledExactlyOnceWith('mp-example', portrait, { headers: { 'x-portos-release-render': 'master' }, silent: true });
  });
  it('does not expose attachment from a different master', async () => {
    api.getReleasePortraitDesign.mockResolvedValue({ ...ready, sourceRenderHistoryId: 'old' });
    render(<ReleasePortraitDesign project={project} replaceProject={vi.fn()} />);
    await screen.findByText('Verified portrait ready for review');
    expect(screen.queryByRole('button', { name: 'Attach reviewed portrait to release' })).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Designed portrait preview')).not.toBeInTheDocument();
  });
  it('can render two selected artwork strips without invoking a provider', async () => {
    api.startReleasePortraitDesign.mockResolvedValue({ status: 'preparing' });
    render(<ReleasePortraitDesign project={project} replaceProject={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Design portrait with agent' }));
    fireEvent.click(screen.getByText('Use separately designed artwork instead'));
    expect(screen.getByRole('button', { name: 'Render reviewed artwork' })).toBeDisabled();
    for (const side of ['top', 'bottom']) {
      fireEvent.click(screen.getByRole('button', { name: `Choose ${side} artwork` }));
      fireEvent.click(screen.getByRole('button', { name: 'Select test image' }));
    }
    fireEvent.click(screen.getByRole('button', { name: 'Render reviewed artwork' }));
    await waitFor(() => expect(api.startReleasePortraitDesign).toHaveBeenCalledExactlyOnceWith('mp-example',
      { brief: expect.any(String), artwork: { top: 'art.png', bottom: 'art.png' } }, { headers: { 'x-portos-release-render': 'master' }, silent: true }));
  });
});
