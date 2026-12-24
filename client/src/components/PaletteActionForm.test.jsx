import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import PaletteActionForm from './PaletteActionForm.jsx';

const SAMPLE_ITEM = {
  id: 'create_note',
  label: 'Create Note',
  parameters: {
    required: ['title'],
    properties: {
      title: { type: 'string', title: 'Title', description: 'Short heading for the note.' },
      tag: { type: 'string', title: 'Tag' },
    },
  },
};

describe('PaletteActionForm', () => {
  it('binds aria-invalid and aria-describedby to the missing required field on submit', () => {
    const onRun = vi.fn();
    render(
      <PaletteActionForm
        item={SAMPLE_ITEM}
        error=""
        submitting={false}
        onRun={onRun}
        onBack={vi.fn()}
      />,
    );

    const titleInput = screen.getByLabelText('Title');
    const tagInput = screen.getByLabelText('Tag');
    expect(titleInput).not.toHaveAttribute('aria-invalid');

    fireEvent.submit(titleInput.closest('form'));

    const alert = screen.getByRole('alert');
    expect(alert).toHaveTextContent('Title is required.');
    expect(titleInput).toHaveAttribute('aria-invalid', 'true');
    expect(titleInput.getAttribute('aria-describedby')).toContain(alert.id);
    expect(document.activeElement).toBe(titleInput);
    expect(tagInput).not.toHaveAttribute('aria-invalid');
    expect(onRun).not.toHaveBeenCalled();

    fireEvent.change(titleInput, { target: { value: 'Hello' } });
    expect(titleInput).not.toHaveAttribute('aria-invalid');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('binds form-level submission errors to the form via aria-describedby', () => {
    render(
      <PaletteActionForm
        item={SAMPLE_ITEM}
        error="Backend unavailable"
        submitting={false}
        onRun={vi.fn()}
        onBack={vi.fn()}
      />,
    );

    const form = screen.getByRole('form', { name: 'Create Note' });
    const alert = screen.getByRole('alert');
    expect(alert).toHaveTextContent('Backend unavailable');
    expect(form).toHaveAttribute('aria-describedby', alert.id);
  });
});
