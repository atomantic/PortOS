import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { renderAndTypeOnMount } from '../../../test/typeOnMount.jsx';
import DawCodePanel from './DawCodePanel';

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
