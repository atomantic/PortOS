import { describe, it, expect } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import ScoreSheet from './ScoreSheet.jsx';

const SCORE = ['clef: treble', 'key: C', 'time: 4/4', 'tempo: 68', '', '| C4q D4q E4q F4q |'].join('\n');

describe('ScoreSheet tempo field', () => {
  it('lets the whole number be retyped after clearing the box', () => {
    render(<ScoreSheet text={SCORE} />);
    const tempo = screen.getByRole('spinbutton');
    expect(tempo).toHaveValue(68);
    fireEvent.change(tempo, { target: { value: '' } });
    expect(tempo).toHaveValue(null);
    fireEvent.change(tempo, { target: { value: '1' } });
    fireEvent.change(tempo, { target: { value: '12' } });
    fireEvent.change(tempo, { target: { value: '120' } });
    expect(tempo).toHaveValue(120);
    fireEvent.blur(tempo);
    expect(tempo).toHaveValue(120);
  });

  it('clamps an out-of-range tempo to the 300 BPM maximum', () => {
    render(<ScoreSheet text={SCORE} />);
    const tempo = screen.getByRole('spinbutton');
    fireEvent.change(tempo, { target: { value: '3000' } });
    fireEvent.blur(tempo);
    expect(tempo).toHaveValue(300);
  });
});
