import { describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { renderAndTypeOnMount } from '../../../test/typeOnMount.jsx';
import DawCodePanel from './DawCodePanel';
import { createTrack, renderTrackCode } from '../../../services/apiTracks.js';

vi.mock('../../../services/apiTracks.js', () => ({
  createTrack: vi.fn(),
  getTrack: vi.fn(async () => ({ renders: [] })),
  renderTrackCode: vi.fn(),
}));

vi.mock('../strudelFrame', () => ({
  CODE_FRAME_SOURCE: 'portos-code-frame',
  STRUDEL_VERSION: '0.0.0-test',
  TONE_VERSION: '0.0.0-test',
  buildStrudelFrameDoc: () => '<!doctype html><title>stub-strudel</title>',
  buildToneFrameDoc: () => '<!doctype html><title>stub-tonejs</title>',
}));

const recordingPanel = ({ trackId = null, onPlaceTake = vi.fn() } = {}) => {
  const lane = { id: 'lane-recording', name: 'Recorded lane', kind: 'tonejs', clips: [], codeSource: 'synthetic test source' };
  const session = { id: 'daw-recording', title: 'Synthetic test', trackId, bpm: 120, timeSignature: [4, 4], bars: 8, importedCodeInert: false, lanes: [lane] };
  return {
    onPlaceTake,
    ui: <DawCodePanel session={session} selectedLane={lane} onEdit={vi.fn()} onSelectLane={vi.fn()} onPlaceTake={onPlaceTake} />,
  };
};

const frameMessage = async (frame, data) => {
  await act(async () => {
    window.dispatchEvent(new MessageEvent('message', { source: frame.contentWindow, data: { source: 'portos-code-frame', ...data } }));
  });
};

const EDITORS = [
  { kind: 'synth', field: 'synthSource', label: 'PortOS Synth source' },
  { kind: 'tonejs', field: 'codeSource', label: 'Tone.js code' },
  { kind: 'supercollider', field: 'scSource', label: 'SuperCollider code' },
];

// Imported code stays inert text, so the panel needs no engine, sandbox or AI writer.
function panel({ kind, field }, source, onEdit = vi.fn()) {
  const lane = { id: 'lane-1', name: 'Example', kind, clips: [], [field]: source };
  const session = { id: 'daw-1', title: 'Example', trackId: null, bpm: 120, timeSignature: [4, 4], bars: 8, importedCodeInert: true, lanes: [lane] };
  return { session, onEdit, ui: <DawCodePanel session={session} selectedLane={lane} onEdit={onEdit} onSelectLane={vi.fn()} onPlaceTake={vi.fn()} /> };
}

it('says which SuperCollider length is allowed', () => {
  render(panel(EDITORS[2], '// saved').ui);
  const length = screen.getByRole('spinbutton', { name: 'Length (s)' });
  expect(length).not.toHaveAccessibleDescription();
  fireEvent.change(length, { target: { value: '4.5' } });
  expect(length).toHaveAccessibleDescription('Use a whole number from 4 to 300 seconds.');
});

describe('DAW frame recording persistence', () => {
  it.each([
    ['existing lane track', 'track-existing'],
    ['first take track', null],
  ])('uploads and places a recording after the stopped message on a %s', async (_label, trackId) => {
    vi.clearAllMocks();
    createTrack.mockResolvedValue({ id: 'track-created' });
    renderTrackCode.mockResolvedValue({ track: { id: 'track-target', audioFilename: 'synthetic.wav', renders: [{ id: 'render-1', audioFilename: 'synthetic.wav' }] } });
    const { ui, onPlaceTake } = recordingPanel({ trackId });
    const { container } = render(ui);
    fireEvent.click(screen.getByRole('button', { name: /Record to lane/ }));
    const frame = await waitFor(() => {
      const mounted = container.querySelector('iframe');
      expect(mounted).toBeTruthy();
      return mounted;
    });
    await frameMessage(frame, { type: 'ready' });
    await frameMessage(frame, { type: 'state', state: 'recording' });
    const recordingId = 1;
    await frameMessage(frame, { type: 'recorded', recordingId, wav: new ArrayBuffer(44) });
    await frameMessage(frame, { type: 'state', state: 'stopped' });

    await waitFor(() => expect(onPlaceTake).toHaveBeenCalledTimes(1));
    expect(createTrack).toHaveBeenCalledTimes(trackId ? 0 : 1);
    expect(renderTrackCode).toHaveBeenCalledTimes(1);
    const [savedTrackId, form] = renderTrackCode.mock.calls[0];
    expect(savedTrackId).toBe(trackId || 'track-created');
    expect(form.get('track').type).toBe('audio/wav');
    expect(form.get('title')).toBe('Recorded lane');
    expect(onPlaceTake).toHaveBeenCalledWith('lane-recording', { trackId: savedTrackId, renderId: 'render-1' });
    expect(screen.getByRole('button', { name: /Record to lane/ })).not.toHaveAttribute('aria-disabled', 'true');
    expect(screen.queryByText('Recording the take…')).toBeNull();
  });

  it('shows upload errors and enables recording again', async () => {
    vi.clearAllMocks();
    renderTrackCode.mockRejectedValue(new Error('Synthetic upload failure'));
    const { ui } = recordingPanel({ trackId: 'track-existing' });
    const { container } = render(ui);
    fireEvent.click(screen.getByRole('button', { name: /Record to lane/ }));
    const frame = await waitFor(() => container.querySelector('iframe'));
    await frameMessage(frame, { type: 'ready' });
    await frameMessage(frame, { type: 'recorded', recordingId: 1, wav: new ArrayBuffer(44) });
    await frameMessage(frame, { type: 'state', state: 'stopped' });
    expect(await screen.findByRole('alert')).toHaveTextContent('Synthetic upload failure');
    expect(screen.getByRole('button', { name: /Record to lane/ })).not.toHaveAttribute('aria-disabled', 'true');
  });

  it('ignores a recorded message when no recording is pending', async () => {
    vi.clearAllMocks();
    const { ui } = recordingPanel({ trackId: 'track-existing' });
    const { container } = render(ui);
    fireEvent.click(screen.getByRole('button', { name: /Record to lane/ }));
    const frame = await waitFor(() => container.querySelector('iframe'));
    await frameMessage(frame, { type: 'ready' });
    await frameMessage(frame, { type: 'recorded', recordingId: 42, wav: new ArrayBuffer(44) });
    expect(renderTrackCode).not.toHaveBeenCalled();
    expect(createTrack).not.toHaveBeenCalled();
  });
});

describe.each(EDITORS)('DAW code panel: $label', (editor) => {
  it('keeps code typed as the editor appears and applies it on blur', () => {
    const { ui, session, onEdit } = panel(editor, '// saved');
    const code = renderAndTypeOnMount(ui, editor.label, '// typed');
    expect(code).toHaveValue('// typed');
    fireEvent.blur(code);
    expect(onEdit).toHaveBeenCalledTimes(1);
    expect(onEdit.mock.calls[0][0](session).lanes[0][editor.field]).toBe('// typed');
  });

  it('keeps the code being typed when the lane changes, and otherwise shows the lane', () => {
    const { rerender } = render(panel(editor, '// saved').ui);
    const code = screen.getByLabelText(editor.label);
    rerender(panel(editor, '// undone').ui);
    expect(code).toHaveValue('// undone');
    fireEvent.change(code, { target: { value: '// typing' } });
    rerender(panel(editor, '// elsewhere').ui);
    expect(code).toHaveValue('// typing');
  });
});
