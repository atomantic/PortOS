import { expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import LiveAccompaniment from './LiveAccompaniment.jsx';
import { liveMusic } from '../../services/apiMusic.js';
import { createMrtSession } from './mrtSession.js';
import { createAudioSave } from './daw/dawAudioSave.js';

vi.mock('../../services/apiMusic.js', () => ({ liveMusic: vi.fn() }));
vi.mock('../../services/apiTracks.js', () => ({ listTrackSummaries: async () => [{ id: '1', title: 'Guide', audioFilename: 'guide.wav' }] }));
vi.mock('./mrtSession.js', () => ({ createMrtSession: vi.fn() }));
vi.mock('./daw/dawAudioSave.js', () => ({ createAudioSave: vi.fn() }));

it('shows platform support on demand without installing', async () => {
  liveMusic.mockResolvedValueOnce({ supported: false });
  render(<LiveAccompaniment />);
  expect(liveMusic).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText(/Live accompaniment/));
  expect(await screen.findByText(/Requires an Apple Silicon/)).toBeTruthy();
  expect(screen.queryByText('Install and verify')).toBeNull();
});

it('routes a library track to the selected role and saves the captured return', async () => {
  liveMusic.mockResolvedValueOnce({ supported: true, ready: true });
  const file = vi.fn();
  const run = vi.fn(async (_title, _file, done) => done());
  createAudioSave.mockReturnValue({ run });
  createMrtSession.mockImplementation(({ finish }) => ({ start: async () => {}, mix: vi.fn(), stop: () => finish(file) }));
  render(<LiveAccompaniment />);
  fireEvent.click(screen.getByText(/Live accompaniment/));
  fireEvent.change((await screen.findByText('Guide')).parentElement, { target: { value: 'guide.wav' } });
  fireEvent.change(screen.getByLabelText(/Role/), { target: { value: 'drums' } });
  fireEvent.click(screen.getByText('Start and record'));
  fireEvent.click(await screen.findByText('Stop'));
  expect(createMrtSession).toHaveBeenCalledWith(expect.objectContaining({ filename: 'guide.wav', role: 'drums' }));
  fireEvent.click(screen.getByText('Save as new track'));
  expect(await screen.findByText(/Saved as a new track/)).toBeTruthy();
  expect(run).toHaveBeenCalledWith('MRT3 drums', file, expect.any(Function));
});
