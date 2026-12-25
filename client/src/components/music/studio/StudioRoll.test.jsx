import { useState } from 'react';
import { it, expect, vi, afterEach } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { compileSongSynth } from '../../../../../server/lib/songSynth/songSynthLanguage.js';
import { validateSynthScore } from '../synthPlayer';
import StudioRoll from './StudioRoll';
import { listMusicLibrary } from '../../../services/apiTracks';
import { formatDateTime } from '../../../lib/formatters';

vi.mock('../../../services/apiTracks', async (importOriginal) => ({
  ...(await importOriginal()),
  listMusicLibrary: vi.fn(),
}));

afterEach(cleanup);

it('writes one layer back to source and reloads its note, sound and automation', () => {
  const source = 'export default song({ bpm:120, bars:2 }, { lead:note("c4 e4"), kick:sound("kick*4") });';
  const load = (code) => validateSynthScore({ score: compileSongSynth(code) }, code).engineScore;
  const score = load(source);
  const onChange = vi.fn();
  render(<StudioRoll source={source} score={score} onChange={onChange} />);
  fireEvent.click(screen.getByText(/Piano roll · instrument/));
  fireEvent.click(screen.getByText('Next note'));
  const set = (label, value) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
  set('Pitch', '67');
  set('Velocity', '0.35');
  set('Sound', 'wavetable');
  set('attack', '0.1');
  set('scoop', '-2');
  set('vowel', 'a');
  set('vowelto', 'e');
  set('onset', 'sh');
  set('coda', 'n');
  set('material', 'glass');
  set('lowwidth', '0');
  set('Vocoder source', 'kick');
  set('vocair', '0.3');
  set('throat', '-3');
  set('room predelay', '0');
  set('hall fade', '5.2');
  set('Master lowtrim', '-3');
  set('Master destination', 'highwidth');
  set('Master highwidth point', '1.4');
  fireEvent.click(screen.getByLabelText(/True peak limiting/));
  set('0%', '0.4');
  fireEvent.click(screen.getByText('Apply to song'));
  const edited = load(onChange.mock.calls[0][0]);
  expect(edited.master.truePeak).toBe(true);
  expect(edited.master.lowtrim).toBe(-3);
  expect(edited.master.automation.highwidth.points[0][1]).toBe(1.4);
  expect(edited.room.predelay).toBe(0);
  expect(edited.hall.fade).toBe(5.2);
  expect(edited.tracks[0].layers[0].notes[0].p).toMatchObject({ scoop: -2, vowel: 'a', vowelto: 'e', throat: -3 });
  expect(edited.tracks[1]).toEqual(score.tracks[1]);
  const layer = edited.tracks[0].layers[0];
  expect(layer.notes[1]).toMatchObject({ n: 67, s: 'wavetable', p: { velocity: 0.35, attack: 0.1 } });
  expect(layer.bus).toMatchObject({ lowwidth: 0, vocodeBy: 'kick', vocair: 0.3 });
  expect(layer.notes[0].p).toMatchObject({ material: 'glass', onset: 'sh', coda: 'n' });
  expect(layer.bus.volume.curve[0]).toBe(0.4);
});

it('creates a playable lane without code and reopens the new instrument with a modulation route and a group', () => {
  const source = 'export default song({bpm:120,bars:2},{lead:note("e4")});';
  const load = (code) => validateSynthScore({ score: compileSongSynth(code) }, code).engineScore;
  const onChange = vi.fn();
  const view = render(<StudioRoll source={source} score={load(source)} onChange={onChange} />);
  const set = (label, value) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
  set('New lane name', 'Strings');
  fireEvent.click(screen.getByText('Add lane'));
  const [next] = onChange.mock.calls[0];
  view.rerender(<StudioRoll source={next} score={load(next)} onChange={onChange} />);
  fireEvent.click(screen.getByText('Add note'));
  set('Pitch', '71');
  set('osc2', 'triangle');
  set('blend', '0.4');
  fireEvent.click(screen.getByText('Add route'));
  fireEvent.click(screen.getByText('Add group'));
  set('Mix group', '0');
  set('Group 1 ratio', '4');
  set('Expression', 'pressure');
  set('pressure point', '0.5');
  set('Timed destination', 'buslpf');
  set('buslpf point', '330');
  fireEvent.click(screen.getByText('Apply to song'));
  const result = load(onChange.mock.calls[1][0]);
  expect(result.groups).toEqual([{ ratio: 4 }]);
  expect(result.tracks[1]).toMatchObject({ name: 'Strings', group: 0 });
  const layer = result.tracks[1].layers[0];
  expect(layer.routes[0]).toMatchObject({ target: 'filter' });
  expect(layer.notes[1]).toMatchObject({ n: 71, p: { blend: 0.4, osc2: 'triangle' } });
  expect(layer.notes[1].expression.pressure.points[0][1]).toBe(0.5);
  expect(layer.bus.buslpf.points[0][1]).toBe(330);
});

it('snaps and transposes only the source phrase and reopens the named mix and synced echo', () => {
  const source = 'export default song({bpm:120,bars:3},{keys:note("c4 e4").nudge(0.05)});\n// @synth-studio {"sections":[{"name":"Turn","from":1,"to":2,"beats":3}]}';
  const load = (code) => validateSynthScore({ score: compileSongSynth(code) }, code);
  const { original, engineScore } = load(source);
  const onChange = vi.fn();
  render(<StudioRoll source={source} score={original} performed={engineScore} onChange={onChange} />);
  const set = (name, value) => fireEvent.change(screen.getByLabelText(name), { target: { value } });
  const click = (text) => fireEvent.click(screen.getByText(text));
  click('Fit Turn');
  click('Snap phrase');
  click('Transpose +1');
  set(/Echo timing/, 'beat');
  click('Add group');
  set('Mix group', '0');
  set('Group 1 name', 'Glass');
  set('Group 1 volume point', '0.3');
  click('Apply to song');
  const edited = load(onChange.mock.calls[0][0]);
  expect(edited.engineScore.groups[0]).toMatchObject({ name: 'Glass', volume: { points: [[0, 0.3, 0.5], [1, 1, 0.5]] } });
  const layer = edited.original.tracks[0].layers[0];
  expect(layer.echo).toEqual({ unit: 'beat', amount: 0.75 });
  expect(layer.notes[0].t).toBe(original.tracks[0].layers[0].notes[0].t);
  expect(layer.notes[2]).toMatchObject({ t: 2, n: 61 });
  expect(layer.notes[4].n).toBe(60);
});

it('maps performed MIDI to source pitch and time, clipping across a section change', async () => {
  const code = 'export default song({bpm:120,bars:3},{keys:note("c4")});\n// @synth-studio {"sections":[{"name":"Turn","from":1,"to":2,"beats":3,"bpm":180,"transpose":7},{"name":"End","from":2,"to":3}]}';
  const { original, engineScore } = validateSynthScore({ score: compileSongSynth(code) }, code);
  const input = new EventTarget();
  const controls = { position: vi.fn(() => 0.5) };
  const onChange = vi.fn();
  const midi = (data) => act(() => input.dispatchEvent(Object.assign(new Event('midimessage'), { data })));
  vi.stubGlobal('navigator', { requestMIDIAccess: async () => ({ inputs: new Map([['input', input]]) }) });
  try {
    render(<StudioRoll source={code} score={original} performed={engineScore} playing {...{ controls, onChange }} />);
    await act(async () => { fireEvent.click(screen.getByText('Capture MIDI during playback')); });
    midi([144, 72, 127]);
    controls.position.mockReturnValue(1.25);
    midi([128, 72, 0]);
    fireEvent.click(screen.getByText('Apply to song'));
    const edited = onChange.mock.calls[0][0];
    const score = validateSynthScore({ score: compileSongSynth(edited) }, edited);
    expect(score.original.tracks[0].layers[0].notes).toContainEqual(expect.objectContaining({ n: 65, t: 3, d: 1 }));
    expect(score.engineScore.tracks[0].layers[0].notes).toContainEqual(expect.objectContaining({ n: 72, t: 0.5, d: 0.5 }));
  } finally { vi.unstubAllGlobals(); }
});

it('writes editable Chimera lyrics and a timed melody to a portable sample', () => {
  const source = 'export default song({bpm:96,bars:2},{voice:note("c4").slow(2)});';
  const load = (code) => validateSynthScore({ score: compileSongSynth(code) }, code).engineScore;
  const onChange = vi.fn();
  render(<StudioRoll score={load(source)} source={source} onChange={onChange} />);
  fireEvent.click(screen.getByText(/Piano roll · instrument/));
  fireEvent.click(screen.getByText('Use Chimera voice'));
  fireEvent.change(screen.getByLabelText('Lyrics'), { target: { value: 'Come home' } });
  fireEvent.change(screen.getByLabelText('Vocal melody'), { target: { value: '52@.5 50' } });
  fireEvent.click(screen.getByText('Apply to song'));
  const sample = load(onChange.mock.calls[0][0]).tracks[0].layers[0].sample;
  expect(sample).toMatchObject({ origin: 'chimera', phrase: { lyrics: 'Come home', melody: '52@.5 50', bpm: 96 } });
});

it('searches for a library stem and saves it as the selected carrier layer’s vocoder source', async () => {
  const source = 'export default song({bpm:120,bars:1},{voice:note("c4"),carrier:stack(note("e4"),note("g4"))});';
  const load = (code) => validateSynthScore({ score: compileSongSynth(code) }, code).engineScore;
  const onChange = vi.fn();
  listMusicLibrary.mockResolvedValue({ tracks: [
    { filename: 'master.mp3', title: 'Sunrise' },
    { filename: 'vocal stem.wav', label: 'Sunrise Vocal', durationSec: 183 },
  ] });
  render(<StudioRoll score={load(source)} source={source} onChange={onChange} />);
  fireEvent.click(screen.getByRole('button', { name: 'Pick from Library' }));
  fireEvent.change(await screen.findByLabelText('Search tracks and stems'), { target: { value: 'vocal' } });
  expect(screen.queryByRole('option', { name: /master.mp3/ })).toBeNull();
  expect(screen.getByRole('option', { name: /Sunrise Vocal.*3:03/ })).toBeTruthy();
  fireEvent.change(screen.getByLabelText('Library audio'), { target: { value: 'vocal stem.wav' } });
  fireEvent.click(screen.getByRole('button', { name: 'Use library sample' }));
  fireEvent.change(screen.getByLabelText('Vocoder carrier'), { target: { value: JSON.stringify({ track: 'carrier', layer: 1 }) } });
  fireEvent.click(screen.getByRole('button', { name: 'Use as Vocoder Modulator' }));
  const [voice, carrier] = load(onChange.mock.calls[0][0]).tracks;
  expect(voice.layers[0]).toMatchObject({ sample: { origin: 'library', filename: 'vocal stem.wav' }, bus: { volume: 0 } });
  expect(carrier.layers[0].bus.vocodeBy).toBeUndefined();
  expect(carrier.layers[1].bus.vocodeBy).toBe('voice');
});

it('names an unnamed library sample by its date, shown, searched and saved without its id', async () => {
  const source = 'export default song({bpm:120,bars:1},{voice:note("c4"),carrier:stack(note("e4"),note("g4"))});';
  const load = (code) => validateSynthScore({ score: compileSongSynth(code) }, code).engineScore;
  const onChange = vi.fn();
  const updatedAt = '2026-01-02T03:04:00.000Z';
  const name = `Audio from ${formatDateTime(updatedAt)}`;
  listMusicLibrary.mockResolvedValue({ tracks: [{ filename: 'music-a.wav', label: 'music-a', updatedAt }] });
  render(<StudioRoll score={load(source)} source={source} onChange={onChange} />);
  fireEvent.click(screen.getByRole('button', { name: 'Pick from Library' }));
  fireEvent.change(await screen.findByLabelText('Search tracks and stems'), { target: { value: 'audio from' } });
  expect(screen.getByRole('option', { name })).toBeTruthy();
  fireEvent.change(screen.getByLabelText('Library audio'), { target: { value: 'music-a.wav' } });
  fireEvent.click(screen.getByRole('button', { name: 'Use library sample' }));
  fireEvent.change(screen.getByLabelText('Vocoder carrier'), { target: { value: JSON.stringify({ track: 'carrier', layer: 1 }) } });
  fireEvent.click(screen.getByRole('button', { name: 'Use as Vocoder Modulator' }));
  expect(load(onChange.mock.calls[0][0]).tracks[0].layers[0].sample).toMatchObject({ filename: 'music-a.wav', label: name });
});

it('lets a phrase source bar be retyped without snapping to the fallback', async () => {
  const user = userEvent.setup();
  const source = 'export default song({bpm:120,bars:3},{keys:note("c4 e4").nudge(0.05)});\n// @synth-studio {"sections":[{"name":"Turn","from":1,"to":2,"beats":3}]}';
  const load = (code) => validateSynthScore({ score: compileSongSynth(code) }, code);
  const { original, engineScore } = load(source);
  render(<StudioRoll source={source} score={original} performed={engineScore} onChange={vi.fn()} />);
  await user.click(screen.getByText('Select phrase'));
  const start = screen.getByLabelText('Source start');
  await user.clear(start);
  await user.type(start, '2');
  expect(start).toHaveValue(2);
  await user.tab();
  expect(start).toHaveValue(2);
});

it('stays on the edited note after Apply, and starts again from the song when another edit replaces it', () => {
  const start = 'export default song({ bpm:120, bars:1 }, { lead:note("c4 e4 g4") });';
  const load = (code) => validateSynthScore({ score: compileSongSynth(code) }, code).engineScore;
  function Host() {
    const [code, setCode] = useState(start);
    return <><button type="button" onClick={() => setCode(start)}>Undo</button>
      <StudioRoll source={code} score={load(code)} focusLane="lead" onChange={setCode} /></>;
  }
  render(<Host />);
  const next = screen.getByText('Next note');
  fireEvent.click(next);
  next.focus();
  fireEvent.click(next);
  expect(next).toHaveAttribute('aria-disabled', 'true');
  expect(next).toHaveFocus();

  // The last note moves to the front of the song, so Apply changes its place in the list.
  const pitch = screen.getByLabelText('Pitch');
  fireEvent.change(pitch, { target: { value: '72' } });
  fireEvent.change(screen.getByLabelText('Start (s)'), { target: { value: '0.1' } });
  const save = screen.getByText('Apply to song');
  save.focus();
  fireEvent.click(save);
  expect(save).toHaveFocus();
  expect(save).toHaveAttribute('aria-disabled', 'true');
  expect(screen.getByLabelText('Pitch')).toHaveValue('72');
  expect(screen.getByText(/^2 \/ 3 · C5$/)).toBeInTheDocument();

  fireEvent.change(pitch, { target: { value: '74' } });
  fireEvent.click(screen.getByText('Undo'));
  expect(screen.getByText(/^1 \/ 3 · C4$/)).toBeInTheDocument();
  expect(save).toHaveAttribute('aria-disabled', 'true');
});

it('keeps the keyboard on Add lane and opens the new lane once the song has it', () => {
  const start = 'export default song({ bpm:120, bars:2 }, { lead:note("c4 e4") });';
  const load = (code) => validateSynthScore({ score: compileSongSynth(code) }, code).engineScore;
  const onChange = vi.fn();
  const view = render(<StudioRoll source={start} score={load(start)} onChange={onChange} />);
  fireEvent.change(screen.getByLabelText('New lane name'), { target: { value: 'Keys' } });
  const add = screen.getByText('Add lane');
  add.focus();
  fireEvent.click(add);
  expect(screen.getByLabelText('Edit lane')).toHaveValue('lead');
  const code = onChange.mock.calls[0][0];
  view.rerender(<StudioRoll source={code} score={load(code)} onChange={onChange} />);
  expect(screen.getByLabelText('Edit lane')).toHaveValue('Keys');
  expect(add).toHaveFocus();
});

it('keeps the keyboard in the studio when the pressed button removes itself or has nothing left to do', async () => {
  const user = userEvent.setup();
  const source = 'export default song({ bpm:120, bars:1 }, { lead:note("c4") });';
  const score = validateSynthScore({ score: compileSongSynth(source) }, source).engineScore;
  const { container } = render(<StudioRoll source={source} score={score} focusLane="lead" onChange={vi.fn()} />);
  container.querySelectorAll('details').forEach((details) => { details.open = true; });
  const press = async (button) => { act(() => button.focus()); await user.keyboard('{Enter}'); };
  const named = (name) => screen.getAllByRole('button', { name })[0];

  fireEvent.change(screen.getByLabelText('attack'), { target: { value: '0.2' } });
  await press(named('Reset attack'));
  expect(screen.getByLabelText('attack')).toHaveFocus();

  const typed = screen.getByLabelText('attack value');
  await user.clear(typed);
  await user.type(typed, '0.3{Enter}');
  expect(typed).toHaveFocus();
  expect(screen.getByLabelText('attack')).toHaveValue('0.3');

  await press(named('Add route'));
  await press(named('Remove route'));
  expect(named('Add route')).toHaveFocus();

  await user.type(screen.getByLabelText('Instrument name'), 'Example');
  await press(named('Save instrument locally'));
  expect(named('Save instrument locally')).toHaveFocus();

  await press(named('Delete point'));
  expect(named('Delete point')).toHaveFocus();
  expect(named('Delete point')).toHaveAttribute('aria-disabled', 'true');

  await press(named('Use Chimera voice'));
  expect(screen.getByLabelText(/^Lyrics/)).toHaveFocus();
  await press(named('Detach sample'));
  expect(named('Use Chimera voice')).toHaveFocus();
});

it('labels mapped piano-roll rows with chop numbers and persists cuts and choke through Apply', () => {
  const sample = { origin: 'import', id: 'd'.repeat(64), root: 48, cuts: [0, 0.25, 0.5, 0.75, 1], choke: true };
  const source = `export default song({ bpm: 120, bars: 1 }, { kit: note("48 49 50 51") });\n// @synth-studio ${JSON.stringify({
    patches: [{ track: 'kit', layer: 0, sample }],
  })}`;
  const load = (code) => validateSynthScore({ score: compileSongSynth(code) }, code).engineScore;
  const onChange = vi.fn();
  render(<StudioRoll source={source} score={load(source)} focusLane="kit" onChange={onChange} />);

  expect(screen.getByText('C3 · Chop 1')).toBeInTheDocument();
  expect(screen.getByText('C#3 · Chop 2')).toBeInTheDocument();
  expect(screen.getByText('D3 · Chop 3')).toBeInTheDocument();
  expect(screen.getByText('D#3 · Chop 4')).toBeInTheDocument();
  expect(screen.getByRole('button', { name: /Note 1 C3 · Chop 1/ })).toBeInTheDocument();

  // Divide into 8 chops and verify Apply writes validated cuts + choke back to the score.
  fireEvent.click(screen.getByRole('button', { name: '8' }));
  expect(screen.getByText('G3 · Chop 8')).toBeInTheDocument();
  fireEvent.click(screen.getByText('Apply to song'));
  const saved = load(onChange.mock.calls[0][0]).tracks[0].layers[0].sample;
  expect(saved.cuts).toHaveLength(9);
  expect(saved.choke).toBe(true);
  expect(saved.root).toBe(48);
});
