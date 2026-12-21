import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { FilmTakesPromptPanel } from './FilmShotPrompt.jsx';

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
    expect(onPatchFinishing).not.toHaveBeenCalled();
    fireEvent.pointerUp(slider);
    expect(onSettleFinishing).toHaveBeenCalledTimes(1);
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
    fireEvent.click(screen.getByRole('button', { name: 'Add note' }));
    expect(onAddNote).toHaveBeenCalledWith('warmer light');
  });
});

describe('Poster on a still take (#25004)', () => {
  const still = { name: 'Take 1', filename: 'door.png', src: '/data/images/door.png', video: false };
  const panel = (props) => render(<FilmTakesPromptPanel workId="w" shot={shot} take={still} choices={[still]} shortfalls={new Map()}
    changeTakes={vi.fn()} onTryFiles={vi.fn()} onGenerate={null} generateBlocked={false} {...props} />);

  it('offers Use as poster on a saved still and saves its filename', () => {
    const onSetPoster = vi.fn();
    panel({ onSetPoster });
    fireEvent.click(screen.getByRole('button', { name: 'Use as poster' }));
    expect(onSetPoster).toHaveBeenCalledWith('door.png');
  });

  it('badges the chosen take and clears the poster from it', () => {
    const onSetPoster = vi.fn();
    panel({ onSetPoster, posterFile: 'door.png' });
    expect(screen.queryByRole('button', { name: 'Use as poster' })).toBeNull();
    expect(screen.getByText('Poster')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Clear poster' }));
    expect(onSetPoster).toHaveBeenCalledWith('');
  });

  it('does not offer a poster on a clip', () => {
    panel({ onSetPoster: vi.fn(), take: { ...still, filename: 'clip.mp4', video: true } });
    expect(screen.queryByRole('button', { name: 'Use as poster' })).toBeNull();
  });
});
