import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { FilmTakesPromptPanel } from './FilmShotPrompt.jsx';

const shot = { sceneId: 'door', startSec: 0, endSec: 4, estimated: false, direction: 'A door.', heading: 'door', action: 'It opens.', takes: [], dialogue: [], narration: [] };

function renderPanel(props) {
  return render(<FilmTakesPromptPanel workId="w" shot={shot} take={null} choices={[]} shortfalls={new Map()}
    changeTakes={vi.fn()} onTryFiles={vi.fn()} onGenerate={vi.fn()} generateBlocked={false}
    promptContext={{ title: 'T', worldStyle: '', cast: { characters: [], places: [] }, savedPrompt: null, onSavePrompt: vi.fn(), ...props.promptContext }} />);
}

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
