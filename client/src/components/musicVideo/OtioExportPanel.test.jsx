import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { exportMusicVideoOtio, getMusicVideoOtioPreflight } from '../../services/apiMusicVideo.js';
import OtioExportPanel from './OtioExportPanel.jsx';

vi.mock('../../services/apiMusicVideo.js', () => ({
  cancelMusicVideoOtio: vi.fn(),
  exportMusicVideoOtio: vi.fn(),
  getMusicVideoOtioPreflight: vi.fn(),
  musicVideoOtioEventsUrl: (id, job) => `/events/${id}/${job}`,
  musicVideoOtioDownloadUrl: (id, job) => `/download/${id}/${job}`,
}));
vi.mock('../../hooks/useSseProgress.js', () => ({
  useSseProgress: url => ({ latestUrl: url, latest: { type: 'progress', stage: 'Baking shot 2' }, closed: false }),
}));

it('keeps the active job across Publish and Files navigation without starting another export', async () => {
  getMusicVideoOtioPreflight.mockResolvedValue({ inspection: 'inspected', estimatedBytes: 100, fps: 24, segments: [], warnings: [], hardCuts: [], omitted: [], blocking: [] });
  exportMusicVideoOtio.mockResolvedValue({ jobId: 'test-job' });
  const publish = render(<OtioExportPanel projectId="example-project" />);
  fireEvent.click(screen.getByRole('button', { name: 'Check editable cut' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Create editable package' }));
  await waitFor(() => expect(screen.getByRole('status').textContent).toContain('Baking shot 2'));
  publish.unmount();

  const files = render(<OtioExportPanel projectId="example-project" cardId="otio-files" />);
  expect(screen.getByRole('status').textContent).toContain('Baking shot 2');
  expect(screen.getByRole('button', { name: 'Cancel export' })).toBeEnabled();
  expect(exportMusicVideoOtio).toHaveBeenCalledTimes(1);
  files.unmount();
});
