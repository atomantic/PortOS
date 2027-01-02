import { useState } from 'react';
import { beforeEach, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

const api = vi.hoisted(() => ({ list: vi.fn(), start: vi.fn(), preview: vi.fn(), cancel: vi.fn(), dismiss: vi.fn() }));
vi.mock('../../../services/apiFilm.js', () => ({
  listFilmTitleDesigns: api.list, startFilmTitleDesign: api.start, previewFilmTitleDesign: api.preview, cancelFilmTitleDesign: api.cancel, dismissFilmTitleDesign: api.dismiss,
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
    available: true, shots, error: null, retry: vi.fn(), frame: { aspect: '4:3', sourceAspect: '16:9' }, settleShot: settle,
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

it('says when the saved text starts after the shot ends', async () => {
  render(<Panel textEffect={{ ...words, startSec: 7 }} />);
  await act(async () => {});
  expect(screen.getByText(/The text starts at 7 s, after this 6 s shot ends/)).toBeInTheDocument();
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

it('can hide, move and restore a credit without replacing its versions or starting a run', async () => {
  render(<Panel textEffect={designed} />);
  await act(async () => {});
  const shown = screen.getByRole('checkbox', { name: 'Show text on Stage and in cuts' });
  expect(shown).toBeChecked();
  const move = screen.getByRole('slider', { name: 'X offset' });
  fireEvent.change(move, { target: { value: '-144' } });
  expect(current.designPlacement).toEqual({ x: -10, y: 0, scale: 100 });
  expect(settle).not.toHaveBeenCalled();
  fireEvent.pointerUp(move);
  expect(settle).toHaveBeenCalledOnce();
  fireEvent.click(shown);
  expect(current).toMatchObject({ ...designed, hidden: true });
  fireEvent.click(screen.getByRole('button', { name: 'Simple style' }));
  expect(shown).not.toBeChecked();
  expect(screen.queryByRole('slider', { name: 'X offset' })).toBeNull();
  fireEvent.click(shown);
  fireEvent.click(screen.getByRole('button', { name: 'Designed by AI' }));
  expect(screen.getByRole('slider', { name: 'X offset' })).toHaveValue('-144');
  fireEvent.click(screen.getByRole('button', { name: 'Reset placement' }));
  expect(current.designPlacement).toBeUndefined();
  expect(current.design.versions).toEqual(designed.design.versions);
  expect(api.start).not.toHaveBeenCalled();
});

it('keeps exact pixel offsets, scale and timing through a round trip between designs', async () => {
  render(<Panel textEffect={{ ...designed, startSec: 1 }} />);
  await act(async () => {});
  const edit = (name, value) => {
    const input = screen.getByRole('spinbutton', { name });
    input.focus();
    fireEvent.change(input, { target: { value } });
    fireEvent.keyDown(input, { key: 'Enter' });
  };
  edit('X offset (px)', '-17');
  edit('Y offset (px)', '43');
  edit('Size (%)', '87');
  expect(settle).toHaveBeenCalledTimes(3);
  fireEvent.click(screen.getByRole('button', { name: 'Version 1' }));
  fireEvent.click(screen.getByRole('button', { name: 'Version 2' }));
  expect(current).toEqual({ ...designed, startSec: 1, designPlacement: { x: -1700 / 1440, y: 4300 / 1080, scale: 87 } });
  expect(screen.getByRole('slider', { name: 'Y offset' })).toHaveValue('43');
  fireEvent.click(screen.getByRole('button', { name: 'Reset placement' }));
  expect(screen.getByRole('spinbutton', { name: 'X offset (px)' })).toHaveValue(0);
  expect(screen.getByRole('spinbutton', { name: 'Size (%)' })).toHaveValue(100);
  expect(current.design).toEqual(designed.design);
});

it('saves a style field on Enter and leaves the field, so Space plays', async () => {
  render(<Panel textEffect={{ ...designed, entrance: 'fade', exit: 'fade', design: { ...designed.design, off: true } }} />);
  await act(async () => {});
  for (const [name, value] of [['Arrival (s)', '1.5'], ['Exit (s)', '0.5'], ['Size (%)', '80']]) {
    settle.mockClear();
    const field = screen.getByRole('spinbutton', { name });
    field.focus();
    fireEvent.change(field, { target: { value } });
    fireEvent.keyDown(field, { key: 'Enter' });
    expect(settle).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('group', { name: 'Text style' })).toHaveFocus();
  }
  expect(current).toMatchObject({ entranceSec: 1.5, exitSec: 0.5, size: 80 });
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
  // Inline confirmation guards deletion and states how many saved versions will be deleted.
  const confirmGroup = screen.getByRole('group', { name: /Remove title from shot pier/ });
  expect(confirmGroup).toHaveTextContent('Deletes 2 saved design versions.');
  expect(current).toEqual(designed);
  // Dismissing with Escape leaves text and saved designs untouched.
  fireEvent.keyDown(confirmGroup, { key: 'Escape' });
  expect(screen.queryByRole('group', { name: /Remove title from shot pier/ })).not.toBeInTheDocument();
  expect(current).toEqual(designed);
  // Cancelling via button also leaves text untouched.
  fireEvent.click(screen.getByRole('button', { name: 'Remove text' }));
  fireEvent.click(within(screen.getByRole('group', { name: /Remove title from shot pier/ })).getByRole('button', { name: 'Cancel' }));
  expect(current).toEqual(designed);
  // Confirming deletes textEffect.
  fireEvent.click(screen.getByRole('button', { name: 'Remove text' }));
  fireEvent.click(within(screen.getByRole('group', { name: /Remove title from shot pier/ })).getByRole('button', { name: 'Remove text' }));
  expect(current).toBeUndefined();
});

it('shows elapsed time and Cancel during an active run, and re-enables inputs after cancellation', async () => {
  const startedAt = new Date(Date.now() - 65_000).toISOString();
  api.list.mockResolvedValue({ runs: [{ shotId: 'pier', draftId: 'd1', status: 'running', stage: 'designing', startedAt }] });
  api.cancel.mockResolvedValue({ runs: [] });
  render(<Panel textEffect={designed} />);
  const stageText = await screen.findByText(/Designing the title/);
  expect(stageText).toBeInTheDocument();
  expect(screen.getByText(/1m 5s/)).toBeInTheDocument();
  // Elapsed timer and Cancel button stay outside role="status".
  const statusRegion = stageText.closest('[role="status"]');
  expect(statusRegion).not.toBeNull();
  expect(statusRegion).not.toHaveTextContent(/1m 5s/);
  expect(within(statusRegion).queryByRole('button', { name: 'Cancel' })).not.toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'New design' })).toBeDisabled();

  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Cancel' })); });
  expect(api.cancel.mock.calls[0].slice(0, 3)).toEqual(['w1', 'd1', 'pier']);
  await waitFor(() => expect(screen.queryByText(/Designing the title/)).not.toBeInTheDocument());
  expect(screen.getByRole('button', { name: 'New design' })).toBeEnabled();
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();
});

it('warns about an active run, cancels it before removing text, and surfaces cancellation failures', async () => {
  const startedAt = new Date().toISOString();
  api.list.mockResolvedValue({ runs: [{ shotId: 'pier', draftId: 'd1', status: 'running', stage: 'checking', startedAt }] });
  let resolveCancel;
  api.cancel
    .mockRejectedValueOnce(new Error('Cancel endpoint unavailable'))
    .mockResolvedValueOnce({ runs: [{ shotId: 'pier', draftId: 'd1', status: 'running', stage: 'checking', startedAt }] })
    .mockImplementationOnce(() => new Promise((resolve) => { resolveCancel = resolve; }));
  render(<Panel textEffect={designed} />);
  expect(await screen.findByText(/Checking that every frame draws/)).toBeInTheDocument();

  fireEvent.click(screen.getByRole('button', { name: 'Remove text' }));
  const confirmGroup = screen.getByRole('group', { name: /Remove title from shot pier/ });
  expect(confirmGroup).toHaveTextContent('Deletes 2 saved design versions.');
  expect(confirmGroup).toHaveTextContent('Cancels the active title design run.');

  // First attempt fails: error is surfaced and textEffect is NOT removed.
  await act(async () => {
    fireEvent.click(within(confirmGroup).getByRole('button', { name: 'Remove text' }));
  });
  expect(screen.getByRole('alert')).toHaveTextContent('Cancel endpoint unavailable');
  expect(current).toEqual(designed);

  // Second attempt returns the run still active (e.g. already committing): error is surfaced and textEffect stays.
  await act(async () => {
    fireEvent.click(within(confirmGroup).getByRole('button', { name: 'Remove text' }));
  });
  expect(screen.getByRole('alert')).toHaveTextContent(/already saving/);
  expect(current).toEqual(designed);

  // Third attempt sequences cancellation before removing textEffect.
  fireEvent.click(within(confirmGroup).getByRole('button', { name: 'Remove text' }));
  expect(within(confirmGroup).getByRole('button', { name: 'Removing…' })).toBeDisabled();
  expect(current).toEqual(designed);

  await act(async () => { resolveCancel({ runs: [] }); });
  expect(current).toBeUndefined();
  expect(api.cancel.mock.calls[2].slice(0, 3)).toEqual(['w1', 'd1', 'pier']);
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
