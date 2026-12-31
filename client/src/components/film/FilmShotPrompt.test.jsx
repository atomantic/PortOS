import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { FilmTakesPromptPanel } from './FilmShotPrompt.jsx';
import { effectiveShotCamera, FILM_CAMERA_STARTERS } from '../../../../server/lib/film/camera/filmCameraSetups.js';
import { composeShotPrompt, scriptShotPrompt, shotMotionText } from '../../lib/filmShotPrompt.js';

const shot = { sceneId: 'door', startSec: 0, endSec: 4, estimated: false, direction: 'A door.', heading: 'door', action: 'It opens.', takes: [], dialogue: [], narration: [], notes: [{ text: 'redo the hands', start: 3, end: 22 }] };

function renderPanel(props) {
  return render(<FilmTakesPromptPanel workId="w" shot={shot} take={null} choices={[]} shortfalls={new Map()}
    changeTakes={vi.fn()} onTryFiles={vi.fn()} onGenerate={vi.fn()} generateBlocked={false}
    promptContext={{ title: 'T', worldStyle: '', cast: { characters: [], places: [] }, savedPrompt: null, onSavePrompt: vi.fn(), ...props.promptContext }} />);
}

describe('Prompt additions and clip sound (#24926)', () => {
  it('keeps a long addition chip inside the dock pane', () => {
    renderPanel({ promptContext: { worldStyle: 'Long style words '.repeat(12) } });
    const chip = screen.getByLabelText('Prompt additions').querySelector('li');
    expect(chip).toHaveClass('min-w-0', 'max-w-full');
  });

  it('adds the shot\'s camera setup and move as chips that can be left out of the sent prompt (#25113)', () => {
    const camera = effectiveShotCamera({ setups: [FILM_CAMERA_STARTERS[2]], defaultId: 'cam-detail' }, undefined);
    renderPanel({ promptContext: { camera } });
    fireEvent.click(screen.getByText('Prepare a frame or clip'));
    const sent = () => screen.getByLabelText('Sent to the generator').value;
    expect(sent()).toContain('Camera: seen from close beside the object that matters');
    expect(sent()).toContain('Camera movement: Slow dolly in');
    fireEvent.click(screen.getByRole('button', { name: /^Camera move:/ }));
    expect(sent()).not.toContain('Camera movement');
    expect(sent()).toContain('Camera: seen from');
    // A film with no setups adds nothing.
    renderPanel({ promptContext: { camera: null } });
    expect(screen.getAllByLabelText('Sent to the generator').at(-1).value).not.toContain('Camera');
  });

  it('previews clip sound while dragging and commits once on release', () => {
    const onPatchFinishing = vi.fn();
    const onPreviewFinishing = vi.fn();
    const onSettleFinishing = vi.fn();
    render(<FilmTakesPromptPanel workId="w" shot={shot} take={{ name: 'Take 1', video: 'v.mp4', filename: 'v.mp4' }} choices={[]} shortfalls={new Map()}
      changeTakes={vi.fn()} onTryFiles={vi.fn()} onGenerate={null} generateBlocked={false}
      savedFinishing={{ clipVolume: 0.5 }} onPatchFinishing={onPatchFinishing} onPreviewFinishing={onPreviewFinishing} onSettleFinishing={onSettleFinishing} />);
    const slider = screen.getByLabelText(/Clip sound/);
    fireEvent.change(slider, { target: { value: '70' } });
    fireEvent.change(slider, { target: { value: '80' } });
    expect(onPreviewFinishing).toHaveBeenLastCalledWith('door', { clipVolume: 0.8 });
    expect(screen.getByText('50% · -6.0 dB')).toBeInTheDocument();
    // Quiet clips can be raised past their recorded level.
    fireEvent.change(slider, { target: { value: '400' } });
    expect(onPreviewFinishing).toHaveBeenLastCalledWith('door', { clipVolume: 4 });
    expect(onPatchFinishing).not.toHaveBeenCalled();
    fireEvent.pointerUp(slider);
    expect(onSettleFinishing).toHaveBeenCalledTimes(1);
  });
});

describe('Hold last frame and the clip length (#24995)', () => {
  const shotLength = (onChange) => ({ scope: 'film', onScope: vi.fn(), filmSec: 4, nextId: null, minSec: 0.1, maxSec: 3600, blocked: null, keepBlocked: 'Last shot', onChange });
  const clipPanel = (props = {}) => {
    const onPatchFinishing = vi.fn();
    render(<FilmTakesPromptPanel workId="w" shot={shot} take={{ name: 'Take 1', video: 'v.mp4', filename: 'v.mp4' }} choices={[]} shortfalls={new Map()}
      changeTakes={vi.fn()} onTryFiles={vi.fn()} onGenerate={null} generateBlocked={false}
      onPatchFinishing={onPatchFinishing} onPreviewFinishing={vi.fn()} onSettleFinishing={vi.fn()} {...props} />);
    return onPatchFinishing;
  };

  it('saves the checkbox as holdLastFrame on the shot', () => {
    const onPatch = clipPanel({ savedFinishing: { holdLastFrame: true } });
    const box = screen.getByLabelText('Hold last frame');
    expect(box).toBeChecked();
    fireEvent.click(box);
    expect(onPatch).toHaveBeenCalledWith('door', { holdLastFrame: false });
  });

  it('shows the clip length and warns before Prepare cut when the start leaves too little of it', () => {
    // The shot is 4 s: starting 2.5 s into a 5 s clip leaves 2.5 s, so it runs out 1.5 s early.
    clipPanel({ clipSec: 5, savedFinishing: { clipStartSec: 2.5 } });
    expect(screen.getByText('of 5 s')).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('Starting at 2.5 s, the clip runs out 1.5 s before the shot ends (clip 5 s, shot 4 s).');
    expect(screen.getByRole('status')).toHaveTextContent('tick Hold last frame');
  });

  it('says the last frame holds instead of warning once Hold last frame is ticked, and stays quiet when the clip is long enough', () => {
    const { unmount } = render(<FilmTakesPromptPanel workId="w" shot={shot} take={{ name: 'Take 1', video: 'v.mp4', filename: 'v.mp4' }} choices={[]} shortfalls={new Map()}
      changeTakes={vi.fn()} onTryFiles={vi.fn()} onGenerate={null} generateBlocked={false} clipSec={3.5} savedFinishing={{ holdLastFrame: true }}
      onPatchFinishing={vi.fn()} onPreviewFinishing={vi.fn()} onSettleFinishing={vi.fn()} />);
    expect(screen.getByRole('status')).toHaveTextContent('The clip ends 0.5 s before the shot does; its last frame holds for 0.5 s.');
    unmount();
    clipPanel({ clipSec: 8, savedFinishing: { clipStartSec: 1 } });
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  });

  it('offers to shorten the shot to what the clip covers, and only when the film can change length', () => {
    const onChange = vi.fn();
    // A 3 s clip from its start leaves the 4 s shot 1 s short; at 24 fps the shot fits in 3 s.
    clipPanel({ clipSec: 3, savedFinishing: {}, shotLength: shotLength(onChange) });
    fireEvent.click(screen.getByRole('button', { name: 'Shorten shot to 3 s' }));
    expect(onChange).toHaveBeenCalledWith(3);
  });

  it('fits the shot to the clip\'s exact frames, at the clip\'s speed', () => {
    const onChange = vi.fn();
    // 3 s + 2 frames covers 74 frames of the 4 s shot; the 0.92 s shown must not cost a frame.
    const { unmount } = render(<FilmTakesPromptPanel workId="w" shot={shot} take={{ name: 'Take 1', video: 'v.mp4', filename: 'v.mp4' }} choices={[]} shortfalls={new Map()}
      changeTakes={vi.fn()} onTryFiles={vi.fn()} onGenerate={null} generateBlocked={false} clipSec={3 + 2 / 24} savedFinishing={{}}
      onPatchFinishing={vi.fn()} onPreviewFinishing={vi.fn()} onSettleFinishing={vi.fn()} shotLength={shotLength(onChange)} />);
    fireEvent.click(screen.getByRole('button', { name: 'Shorten shot to 3.08 s' }));
    expect(onChange).toHaveBeenLastCalledWith(74 / 24);
    unmount();
    // At 48 fps (speedFps +24, 2x), 1 s into a 4 s clip leaves 3 s of source: 1.5 s of shot.
    clipPanel({ clipSec: 4, savedFinishing: { clipStartSec: 1, speedFps: 24 }, shotLength: shotLength(onChange) });
    fireEvent.click(screen.getByRole('button', { name: 'Shorten shot to 1.5 s' }));
    expect(onChange).toHaveBeenLastCalledWith(1.5);
  });

  it('leaves out Shorten shot without a handler or once the last frame holds', () => {
    const { unmount } = render(<FilmTakesPromptPanel workId="w" shot={shot} take={{ name: 'Take 1', video: 'v.mp4', filename: 'v.mp4' }} choices={[]} shortfalls={new Map()}
      changeTakes={vi.fn()} onTryFiles={vi.fn()} onGenerate={null} generateBlocked={false} clipSec={3} savedFinishing={{ holdLastFrame: true }}
      onPatchFinishing={vi.fn()} onPreviewFinishing={vi.fn()} onSettleFinishing={vi.fn()} shotLength={shotLength(vi.fn())} />);
    expect(screen.queryByRole('button', { name: /^Shorten shot to/ })).toBeNull();
    unmount();
    clipPanel({ clipSec: 3, savedFinishing: {} });
    expect(screen.queryByRole('button', { name: /^Shorten shot to/ })).toBeNull();
  });

  it('shows no length or warning while the clip length is unknown', () => {
    clipPanel({ clipSec: null, savedFinishing: { clipStartSec: 100 } });
    expect(screen.queryByText(/^of /)).not.toBeInTheDocument();
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  });
});

describe('ShotPrompt typed draft (#24803)', () => {
  it('reverts a whitespace-only entry to the script prompt on blur', () => {
    const onSavePrompt = vi.fn();
    renderPanel({ promptContext: { onSavePrompt } });
    const box = screen.getByLabelText('Visual prompt for this shot');
    const script = box.value;
    fireEvent.change(box, { target: { value: '   ' } });
    fireEvent.blur(box);
    expect(onSavePrompt).toHaveBeenCalledWith(null);
    expect(box.value).toBe(script);
  });
});

describe('Shot notes (#24996)', () => {
  it('lists notes, adds one and finishes one through the script edit callbacks', () => {
    const onAddNote = vi.fn();
    const onDoneNote = vi.fn();
    render(<FilmTakesPromptPanel workId="w" shot={shot} take={null} choices={[]} shortfalls={new Map()}
      changeTakes={vi.fn()} onTryFiles={vi.fn()} onGenerate={null} generateBlocked={false} onAddNote={onAddNote} onDoneNote={onDoneNote} />);
    expect(screen.getByText('redo the hands')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Done: redo the hands' }));
    expect(onDoneNote).toHaveBeenCalledWith(shot.notes[0]);
    fireEvent.change(screen.getByLabelText('Note for this shot'), { target: { value: 'warmer light' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add shot note' }));
    expect(onAddNote).toHaveBeenCalledWith('warmer light');
  });
});

describe('Poster and take notes on a take (#25004)', () => {
  const still = { name: 'Take 1', filename: 'door.png', src: '/data/images/door.png', video: false };
  const panel = (props) => render(<FilmTakesPromptPanel workId="w" shot={shot} take={still} choices={[still]} shortfalls={new Map()}
    changeTakes={vi.fn()} onTryFiles={vi.fn()} onGenerate={null} generateBlocked={false} {...props} />);

  it('offers Use as poster on a saved still in the overflow menu and saves its filename', () => {
    const onSetPoster = vi.fn();
    panel({ onSetPoster });
    fireEvent.click(screen.getByRole('button', { name: 'More actions' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Use as poster' }));
    expect(onSetPoster).toHaveBeenCalledWith('door.png');
  });

  it('badges the chosen take and clears the poster from it', () => {
    const onSetPoster = vi.fn();
    panel({ onSetPoster, posterFile: 'door.png' });
    expect(screen.getByText('Poster')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'More actions' }));
    expect(screen.queryByRole('menuitem', { name: 'Use as poster' })).toBeNull();
    fireEvent.click(screen.getByRole('menuitem', { name: 'Clear poster' }));
    expect(onSetPoster).toHaveBeenCalledWith('');
  });

  it('does not offer a poster on a clip', () => {
    panel({ onSetPoster: vi.fn(), take: { ...still, filename: 'clip.mp4', video: true } });
    expect(screen.queryByRole('button', { name: 'More actions' })).toBeNull();
  });

  it('adds and edits a take note from the docked panel overflow menu', () => {
    const onNote = vi.fn();
    const { rerender } = panel({ onNote });
    fireEvent.click(screen.getByRole('button', { name: 'More actions' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Add take note' }));
    const field = screen.getByRole('textbox', { name: 'Take note' });
    fireEvent.change(field, { target: { value: 'Softer rim light' } });
    fireEvent.blur(field, { relatedTarget: null });
    expect(onNote).toHaveBeenCalledWith(still, 'Softer rim light');

    const noted = { ...still, note: 'Softer rim light' };
    rerender(<FilmTakesPromptPanel workId="w" shot={shot} take={noted} choices={[noted]} shortfalls={new Map()}
      changeTakes={vi.fn()} onTryFiles={vi.fn()} onGenerate={null} generateBlocked={false} onNote={onNote} />);
    expect(screen.getByText('Note: Softer rim light')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'More actions' }));
    expect(screen.getByRole('menuitem', { name: 'Edit take note' })).toBeInTheDocument();
  });
});

describe('Motion from still (#25114)', () => {
  const STYLE = 'cinematic film still, 2.39:1 widescreen composition';
  const still = { name: 'Lamp', filename: 'lamp.png', src: '/data/images/lamp.png', video: false, review: 'approved' };
  const pier = { ...shot, sceneId: 'A1', heading: 'EXT. PIER - DAY', direction: 'Close-up from ankle height', action: 'A wheel turns.', notes: [], takes: [still] };
  const camera = effectiveShotCamera({ setups: [FILM_CAMERA_STARTERS[2]], defaultId: 'cam-detail' }, undefined);
  const motionPanel = ({ target = pier, savedMotion = null, ...context } = {}) => {
    const calls = { onGenerate: vi.fn(), onSaveMotion: vi.fn(), onSavePrompt: vi.fn() };
    render(<FilmTakesPromptPanel workId="w" shot={target} take={null} choices={[]} shortfalls={new Map()}
      changeTakes={vi.fn()} onTryFiles={vi.fn()} onGenerate={calls.onGenerate} generateBlocked={false}
      promptContext={{ title: 'Example', worldStyle: STYLE, cast: { characters: [], places: [] }, savedPrompt: null, savedMotion, camera, screenTravel: 'right',
        onSavePrompt: calls.onSavePrompt, onSaveMotion: calls.onSaveMotion, onOpen: vi.fn(), ...context }} />);
    fireEvent.click(screen.getByText('Prepare a frame or clip'));
    return calls;
  };
  const clipView = () => fireEvent.click(screen.getByRole('button', { name: 'Clip' }));
  const count = (text, part) => text.split(part).length - 1;

  it('offers Motion from still on a shot with a start still and saves the choice', () => {
    const { onSaveMotion } = motionPanel();
    clipView();
    expect(screen.getByLabelText('Sent to Video Gen').value).toContain('film still');
    fireEvent.click(screen.getByLabelText('Motion from still'));
    expect(onSaveMotion).toHaveBeenCalledWith({ motionMode: true });
  });

  it('sends the motion text with the camera and screen travel once each, while the frame keeps its full style', () => {
    const { onGenerate } = motionPanel({ savedMotion: { motionMode: true } });
    expect(screen.getByLabelText('Sent to the generator').value).toContain('film still');
    fireEvent.click(screen.getByRole('button', { name: 'Open Image Gen' }));
    expect(onGenerate.mock.calls[0][1]).toContain('2.39:1');
    clipView();
    expect(screen.getByLabelText(/Motion from the still/).value).toBe('A wheel turns. Hold the final frame for one beat.');
    const sent = screen.getByLabelText('Sent to Video Gen').value;
    for (const repeated of ['film still', '2.39:1', 'Example', 'EXT. PIER', 'seen from']) expect(sent).not.toContain(repeated);
    for (const once of ['A wheel turns', 'Camera movement: ', 'Direction of travel: ']) expect(count(sent, once)).toBe(1);
    fireEvent.click(screen.getByRole('button', { name: 'Open Video Gen' }));
    expect(onGenerate).toHaveBeenLastCalledWith('video', sent, pier, []);
    // The same composition the batch sends from the saved shot.
    expect(sent).toBe(composeShotPrompt({ title: 'Example', shot: pier, text: scriptShotPrompt(pier), worldStyle: STYLE, camera, screenTravel: 'right', motion: shotMotionText(pier, { motionMode: true }) }).prompt);
  });

  it('saves and resets the motion text apart from the visual prompt, keeping an authored lighting change', () => {
    const { onSaveMotion, onSavePrompt } = motionPanel({ savedMotion: { motionMode: true, motionPrompt: 'The wheel stops.' } });
    clipView();
    const box = screen.getByLabelText(/Motion from the still/);
    fireEvent.change(box, { target: { value: 'The wheel stops as the light dims to dusk.' } });
    expect(screen.getByLabelText('Sent to Video Gen').value.startsWith('The wheel stops as the light dims to dusk.')).toBe(true);
    fireEvent.blur(box);
    expect(onSaveMotion).toHaveBeenLastCalledWith({ motionPrompt: 'The wheel stops as the light dims to dusk.' });
    fireEvent.click(screen.getByRole('button', { name: 'Reset motion' }));
    expect(onSaveMotion).toHaveBeenLastCalledWith({ motionPrompt: null });
    expect(onSavePrompt).not.toHaveBeenCalled();
  });

  it('returns visibly to the full visual prompt when the start still goes away, keeping the motion text', () => {
    const { onGenerate } = motionPanel({ target: { ...pier, takes: [] }, savedMotion: { motionMode: true, motionPrompt: 'The wheel stops.' } });
    clipView();
    expect(screen.getByRole('status')).toHaveTextContent('Your motion text is kept');
    expect(screen.queryByLabelText('Motion from still')).toBeNull();
    const sent = screen.getByLabelText('Sent to Video Gen').value;
    expect(sent).toContain('film still');
    expect(sent).not.toContain('The wheel stops.');
    fireEvent.click(screen.getByRole('button', { name: 'Open Video Gen' }));
    expect(onGenerate.mock.calls[0][1]).toBe(sent);
  });
});

describe('Guide-only cast sheets (#27729)', () => {
  const speaking = { ...shot, action: 'Mara opens it.' };
  const panel = (guideSheets, chooseGuide = vi.fn()) => {
    render(<FilmTakesPromptPanel workId="w" shot={speaking} take={null} choices={[]} shortfalls={new Map()} changeTakes={vi.fn()} onTryFiles={vi.fn()}
      onGenerate={vi.fn()} generateBlocked={false} promptContext={{ title: 'T', worldStyle: '', savedPrompt: null, onSavePrompt: vi.fn(),
        cast: { characters: [{ id: 'c1', name: 'Mara', guideSheets }], places: [], chooseGuide } }} />);
    fireEvent.click(screen.getByText('Prepare a frame or clip'));
    return chooseGuide;
  };
  const option = (filename) => ({ ingredientId: 'cat-mara', filename, variant: 'photographic', label: 'Photographic turnaround' });

  it('names the sheet the single guide loads', () => {
    panel([option('one.png')]);
    expect(screen.getByText(/reference sheet loaded: Mara \(one\.png\)/)).toBeInTheDocument();
  });

  it('offers a choice when several guides qualify and sends none', () => {
    const choose = panel([option('one.png'), option('two.png')]);
    expect(screen.queryByText(/reference sheet loaded/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /two\.png/ }));
    expect(choose).toHaveBeenCalledWith(option('two.png'));
  });
});

it('edits the take on screen from the shot page, once the draft is saved', () => {
  const onEditTake = vi.fn();
  const clip = { name: 'Take 1', video: true, filename: 'v.mp4', src: '/v.mp4' };
  const still = { name: 'Still', video: false, filename: 's.png', src: '/s.png' };
  const panel = (props) => (
    <FilmTakesPromptPanel workId="w" shot={shot} take={clip} choices={[]} shortfalls={new Map()} changeTakes={vi.fn()} onTryFiles={vi.fn()}
      onGenerate={null} generateBlocked={false} onOpenEditor={vi.fn()} onEditTake={onEditTake} {...props} />
  );
  const { rerender } = render(panel());
  fireEvent.click(screen.getByRole('button', { name: 'Edit clip' }));
  expect(onEditTake).toHaveBeenLastCalledWith(clip);
  rerender(panel({ take: still }));
  fireEvent.click(screen.getByRole('button', { name: 'Edit still' }));
  expect(onEditTake).toHaveBeenLastCalledWith(still);
  rerender(panel({ editBlocked: 'Save the script before editing a take.' }));
  expect(screen.getByRole('button', { name: 'Edit clip' })).toBeDisabled();
  rerender(panel({ take: { ...still, review: 'rejected' } }));
  expect(screen.queryByRole('button', { name: 'Edit still' })).toBeNull();
});
