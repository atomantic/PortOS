import { useState } from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { JobFormFieldsEditor } from './JobFormFields';

function ControlledEditor({ initialFields, onFieldsChange }) {
  const [fields, setFields] = useState(initialFields);
  return (
    <JobFormFieldsEditor
      fields={fields}
      onChange={(next) => {
        setFields(next);
        onFieldsChange?.(next);
      }}
    />
  );
}

const twoSelectFields = () => [
  {
    key: 'color',
    label: 'Color',
    type: 'select',
    options: [{ value: 'red', label: 'Red' }, { value: 'blue', label: 'Blue' }],
  },
  {
    key: 'size',
    label: 'Size',
    type: 'select',
    options: [{ value: 'small' }, { value: 'large' }],
  },
];

describe('JobFormFieldsEditor', () => {
  it('preserves each Choice field options in OptionsEditor when reordering two select fields', () => {
    const onFieldsChange = vi.fn();
    render(<ControlledEditor initialFields={twoSelectFields()} onFieldsChange={onFieldsChange} />);

    let choiceTextareas = screen.getAllByLabelText('Choices');
    expect(choiceTextareas[0]).toHaveValue('red|Red\nblue|Blue');
    expect(choiceTextareas[1]).toHaveValue('small\nlarge');

    // Type a trailing blank line in the first Choice field so we also verify
    // raw textarea state moves with the field rather than staying at index 0.
    fireEvent.change(choiceTextareas[0], { target: { value: 'red|Red\nblue|Blue\n' } });

    fireEvent.click(screen.getByRole('button', { name: 'Move Color down' }));

    choiceTextareas = screen.getAllByLabelText('Choices');
    expect(choiceTextareas[0]).toHaveValue('small\nlarge');
    expect(choiceTextareas[1]).toHaveValue('red|Red\nblue|Blue\n');

    // Editing the now-first field (Size) must update Size, not overwrite it with Color's options.
    fireEvent.change(choiceTextareas[0], { target: { value: 'small\nlarge\nmedium' } });

    const latest = onFieldsChange.mock.calls.at(-1)[0];
    expect(latest.map((f) => f.key)).toEqual(['size', 'color']);
    expect(latest[0].options).toEqual([
      { value: 'small' },
      { value: 'large' },
      { value: 'medium' },
    ]);
    expect(latest[1].options).toEqual([
      { value: 'red', label: 'Red' },
      { value: 'blue', label: 'Blue' },
    ]);
  });

  it('preserves surviving Choice field options without stale carryover when deleting the first select field', () => {
    const onFieldsChange = vi.fn();
    render(<ControlledEditor initialFields={twoSelectFields()} onFieldsChange={onFieldsChange} />);

    const remove = screen.getByRole('button', { name: 'Remove Color' });
    expect(remove).toHaveClass('pointer-coarse:min-h-11');
    fireEvent.click(remove);

    const choiceTextareas = screen.getAllByLabelText('Choices');
    expect(choiceTextareas).toHaveLength(1);
    expect(choiceTextareas[0]).toHaveValue('small\nlarge');

    fireEvent.change(choiceTextareas[0], { target: { value: 'small\nlarge\nxl' } });

    const latest = onFieldsChange.mock.calls.at(-1)[0];
    expect(latest).toEqual([
      {
        key: 'size',
        label: 'Size',
        type: 'select',
        options: [{ value: 'small' }, { value: 'large' }, { value: 'xl' }],
      },
    ]);
  });

  it('never leaks internal client row keys into emitted field payloads', () => {
    const onFieldsChange = vi.fn();
    render(<ControlledEditor initialFields={twoSelectFields()} onFieldsChange={onFieldsChange} />);

    const add = screen.getByRole('button', { name: 'Add field' });
    expect(add).toHaveClass('pointer-coarse:min-h-11');
    fireEvent.click(add);
    const labelInputs = screen.getAllByLabelText('Label');
    fireEvent.change(labelInputs[2], { target: { value: 'Notes' } });
    fireEvent.click(screen.getByRole('button', { name: 'Move Color down' }));
    fireEvent.click(screen.getByRole('button', { name: 'Remove Size' }));

    for (const [emitted] of onFieldsChange.mock.calls) {
      for (const field of emitted) {
        expect(Object.getOwnPropertyNames(field)).not.toContain('_rowId');
        expect(Object.getOwnPropertySymbols(field)).toEqual([]);
        expect(Object.keys(field).every((k) => !k.startsWith('_'))).toBe(true);
      }
    }
  });
});
