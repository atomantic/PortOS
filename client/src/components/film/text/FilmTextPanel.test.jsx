import { useState } from 'react';
import { beforeEach, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

const api = vi.hoisted(() => ({ list: vi.fn(), start: vi.fn(), preview: vi.fn(), dismiss: vi.fn() }));
vi.mock('../../../services/apiFilm.js', () => ({
  listFilmTitleDesigns: api.list, startFilmTitleDesign: api.start, previewFilmTitleDesign: api.preview, dismissFilmTitleDesign: api.dismiss,
}));
vi.mock('../../models/DefaultModelWidget', () => ({ DefaultModelRunsOn: () => <p>Runs on Example</p> }));
vi.mock('../../../hooks/useDefaultModel.js', () => ({ default: () => ({}), defaultModelSelection: () => ({ providerId: '', model: '', effort: '' }) }));
vi.mock('./ShotTextPreview.jsx', () => ({ default: ({ effect }) => <output aria-label="Preview">{effect?.text ?? 'none'}</output> }));

const { default: FilmTextPanel } = await import('./FilmTextPanel.jsx');

const shot = { sceneId: 'pier', startSec: 0, endSec: 6 };
const words = { text: 'Harbor Days', font: 'serif', position: 'center', entrance: 'fade', entranceSec: 0.8, size: 70 };
const version = (id, note) => ({ id, code: 'function render(ctx, env) { ctx.fillText(env.title, 0, 0); }', ...(note ? { note } : {}) });
const designed = { ...words, design: { active: 'v2', brief: 'Slow serif', versions: [version('v1'), version('v2', 'Warmer')] } };

let current;
let settle;
function Panel({ textEffect, ...props }) {
  const [shots, setShots] = useState(textEffect ? { pier: { textEffect } } : {});
  current = shots.pier?.textEffect;
  const finishing = {
    available: true, shots, error: null, retry: vi.fn(), frame: { aspect: '16:9' }, settleShot: settle,
    previewShot: (id, { textFields }) => setShots((all) => ({ ...all, [id]: { textEffect: { ...all[id]?.textEffect, ...textFields } } })),
    patchShot: (id, patch) => setShots((all) => ({ ...all, [id]: { ...all[id], ...patch } })),
  };
  return <FilmTextPanel workId="w1" draftId="d1" shot={shot} finishing={finishing} stable dirty={false} {...props} />;
}

beforeEach(() => {
  settle = vi.fn();
  for (const mock of Object.values(api)) mock.mockReset();
  api.list.mockResolvedValue({ runs: [] });
});

it('starts with a designed title, and sends the words and the direction as typed', async () => {
  api.preview.mockResolvedValue({ prompt: 'THE WHOLE REQUEST', additions: [] });
  api.start.mockResolvedValue({ runs: [{ shotId: 'pier', draftId: 'd1', status: 'running', stage: 'designing' }] });
  render(<Panel />);
  const design = screen.getByRole('button', { name: 'Design title' });
  expect(design).toBeDisabled();
  fireEvent.change(screen.getByLabelText('Title on shot pier'), { target: { value: 'Harbor Days' } });
  // The words being typed do not switch the panel to the simple style.
  expect(screen.getByRole('button', { name: 'Designed by AI' })).toHaveAttribute('aria-pressed', 'true');
  fireEvent.change(screen.getByLabelText('Second line (optional)'), { target: { value: 'A summer ' } });
  fireEvent.change(screen.getByLabelText('Direction'), { target: { value: 'Letters drift into focus' } });
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'See what is sent' })); });
  expect(await screen.findByText(/THE WHOLE REQUEST/)).toBeInTheDocument();
  await act(async () => { fireEvent.click(design); });
  const sent = { shotId: 'pier', text: 'Harbor Days', subtitle: 'A summer ', startSec: 0, endSec: null, brief: 'Letters drift into focus', note: '' };
  expect(api.preview.mock.calls[0].slice(0, 3)).toEqual(['w1', 'd1', sent]);
  expect(api.start.mock.calls[0].slice(0, 3)).toEqual(['w1', 'd1', sent]);
  expect(await screen.findByText(/Designing the title/)).toBeInTheDocument();
  expect(design).toBeDisabled();
});

it('switches versions, asks for a change, and keeps the design while the simple style shows', async () => {
  api.start.mockResolvedValue({ runs: [] });
  render(<Panel textEffect={designed} />);
  const versions = within(screen.getByRole('group', { name: 'Title versions' }));
  expect(versions.getByRole('button', { name: 'Version 2' })).toHaveAttribute('aria-pressed', 'true');
  fireEvent.click(versions.getByRole('button', { name: 'Version 1' }));
  expect(current.design.active).toBe('v1');
  expect(settle).toHaveBeenCalled();
  fireEvent.change(screen.getByLabelText('What should change?'), { target: { value: 'Slower' } });
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Change this version' })); });
  expect(api.start.mock.calls[0][2]).toMatchObject({ note: 'Slower', brief: 'Slow serif' });
  fireEvent.click(screen.getByRole('button', { name: 'Simple style' }));
  expect(current.design).toMatchObject({ off: true, active: 'v1' });
  expect(current.design.versions).toHaveLength(2);
  fireEvent.click(screen.getByRole('button', { name: 'lower left' }));
  fireEvent.change(screen.getByLabelText('Leaves'), { target: { value: 'fade' } });
  expect(current).toMatchObject({ position: 'lower-left', exit: 'fade', design: { off: true } });
});

it('never deletes a design because the title was cleared while retyping it', async () => {
  render(<Panel textEffect={designed} />);
  await act(async () => {});
  const title = screen.getByLabelText('Title on shot pier');
  fireEvent.change(title, { target: { value: '' } });
  expect(title).toHaveValue('');
  expect(current).toEqual(designed);
  fireEvent.blur(title);
  expect(title).toHaveValue('Harbor Days');
  fireEvent.click(screen.getByRole('button', { name: 'Remove text' }));
  expect(current).toBeUndefined();
});

it('shows why a design failed until it is dismissed, and waits for a saved script', async () => {
  api.list.mockResolvedValue({ runs: [{ shotId: 'pier', draftId: 'd1', status: 'failed', message: 'The code never finished.' }] });
  api.dismiss.mockResolvedValue({ runs: [] });
  render(<Panel textEffect={words} dirty />);
  fireEvent.click(screen.getByRole('button', { name: 'Designed by AI' }));
  expect(await screen.findByText('The code never finished.')).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Design title' })).toBeDisabled();
  expect(screen.getByText(/Save the script first/)).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
  await waitFor(() => expect(screen.queryByText('The code never finished.')).not.toBeInTheDocument());
});
