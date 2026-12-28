import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';

const { default: FilmScriptEditor } = await import('./FilmScriptEditor.jsx');

const body = '[[SHOT A1 4s]]\nThe last train leaves.';
const shot = {
  sceneId: 'A1', number: 1, heading: 'EXT. STATION', section: 1, chapterId: null, startSec: 0, endSec: 4,
  sourceStart: 15, sourceEnd: body.length, markerStart: 0, markerText: '[[SHOT A1 4s]]', seconds: '4', direction: '',
  estimated: false, blocks: [{ text: 'The last train leaves.' }], sound: '', takes: [],
};
const plan = { scenes: [shot], sections: [{ label: 'Opening', startSec: 0, endSec: 4, number: 1 }], duration: 4, issues: [] };

function renderEditor(props = {}) {
  const onChange = vi.fn();
  const utils = render(<FilmScriptEditor body={body} plan={plan} shotId="A1" editShotId="A1" onChange={onChange}
    onSave={vi.fn()} onSelect={vi.fn()} onRehearse={vi.fn()} dirty={false} saving={false} {...props} />);
  return { ...utils, onChange };
}

describe('FilmScriptEditor duration input', () => {
  it('keeps partial duration entries out of the body and commits the complete value', () => {
    const { onChange } = renderEditor();
    const input = screen.getByLabelText(/Duration in seconds/);
    fireEvent.change(input, { target: { value: '' } });
    fireEvent.change(input, { target: { value: '0' } });
    fireEvent.change(input, { target: { value: '3601' } });
    fireEvent.change(input, { target: { value: '1.2345' } });
    expect(onChange).not.toHaveBeenCalled();
    expect(input).toHaveAttribute('aria-invalid', 'true');
    fireEvent.change(input, { target: { value: '12' } });
    expect(onChange).toHaveBeenLastCalledWith('[[SHOT A1 12s]]\nThe last train leaves.');
    expect(input).toHaveValue(12);
    expect(input).not.toHaveAttribute('aria-invalid');
  });

  it('reverts an unfinished duration to the saved value on blur', () => {
    const { onChange } = renderEditor();
    const input = screen.getByLabelText(/Duration in seconds/);
    fireEvent.change(input, { target: { value: '' } });
    fireEvent.blur(input);
    expect(input).toHaveValue(4);
    expect(onChange).not.toHaveBeenCalled();
  });
});

describe('FilmScriptEditor camera direction', () => {
  it('replaces bracket and line characters so the shot marker stays well formed', () => {
    const { onChange } = renderEditor();
    fireEvent.change(screen.getByLabelText(/Camera direction/), { target: { value: 'Wide]shot' } });
    expect(onChange).toHaveBeenLastCalledWith('[[SHOT A1 4s | Wide shot]]\nThe last train leaves.');
  });
});

describe('FilmScriptEditor full text', () => {
  it('opens at the marker of the selected shot, and at the top without one', () => {
    const long = `Cold open.\r\n\r\n${body}`;
    const at = { ...shot, markerStart: long.indexOf('[[SHOT'), sourceStart: long.indexOf('The last') };
    const props = { body: long, plan: { ...plan, scenes: [{ ...at, sourceEnd: long.length }] }, editShotId: null };
    for (const [shotId, caret] of [['A1', 'Cold open.\n\n'.length], [undefined, 0]]) {
      const { unmount } = renderEditor({ ...props, shotId });
      fireEvent.click(screen.getByRole('button', { name: 'Edit full text' }));
      const field = screen.getByLabelText('Full screenplay');
      if (shotId) {
        expect(field).toHaveFocus();
        expect(field.selectionStart).toBe(caret);
      } else {
        expect(field.scrollTop).toBe(0);
      }
      unmount();
    }
  });
});
