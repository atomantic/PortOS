import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { MemoryRouter } from '../../lib/router/index.js';
import { useState } from 'react';
import { expect, it, vi } from 'vitest';
import ProjectVoiceOver from './ProjectVoiceOver.jsx';
import { renderVoiceOverLines } from '../../services/apiProjectVoiceOver.js';
vi.mock('../../services/apiProjectVoiceOver.js', () => ({ renderVoiceOverLines: vi.fn(), previewVoiceOverMix: vi.fn() }));
vi.mock('./VoicePicker.jsx', () => ({ default: ({ onChange }) => <button type="button" onClick={() => onChange('piper:example')}>Choose example voice</button> }));

it('places a suggested line on a downbeat and shows a missing engine beside its saved line', async () => {
  const save = vi.fn(async (id, patch) => ({ id, ...patch }));
  renderVoiceOverLines.mockImplementation(async lines => ({ lines: lines.map(line => ({ id: line.id, error: 'Voice engine unavailable' })) }));
  function Editor() {
    const [project, setProject] = useState({ id: 'example', audioAnalysis: { durationSec: 8, downbeats: [0, 4] },
      scenes: [{ sceneId: 'intro', startSec: 3.7, voiceOverProposal: 'A new day.' }] });
    return <ProjectVoiceOver project={project} tool="music-video" saveProject={save} onUpdated={updates => setProject({ ...project, ...updates })} />;
  }
  render(<MemoryRouter><Editor /></MemoryRouter>);
  fireEvent.click(screen.getByRole('button', { name: /Use suggestion/ }));
  fireEvent.click(screen.getByRole('button', { name: 'Choose example voice' }));
  fireEvent.click(screen.getByRole('button', { name: 'Snap to downbeat' }));
  fireEvent.click(screen.getByRole('button', { name: 'Save lines' }));
  expect(save).toHaveBeenCalledWith('example', { voiceOverLines: [{ id: expect.any(String), text: 'A new day.', voice: 'piper:example', startSec: 4, gainDb: 0, duck: true }] }, { silent: true });
  await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('Voice engine unavailable'));
  fireEvent.click(screen.getByRole('button', { name: 'Regenerate line' }));
  await waitFor(() => expect(renderVoiceOverLines).toHaveBeenCalledWith([expect.objectContaining({ text: 'A new day.' })], expect.objectContaining({ regenerateId: expect.any(String) })));
});
