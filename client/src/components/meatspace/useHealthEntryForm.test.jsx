import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useHealthEntryForm } from './useHealthEntryForm.js';

const EMPTY = { date: '', value: '' };

function Harness({ validate, onSave, onSuccess, fallbackError }) {
  const {
    showForm, focusRef, form, setForm, saving, fieldErrors, formError,
    openForm, closeForm, handleSave,
  } = useHealthEntryForm({
    initialForm: EMPTY,
    validate,
    onSave,
    onSuccess,
    fallbackError,
  });

  return (
    <div>
      {!showForm && (
        <button ref={focusRef} type="button" onClick={openForm}>Add</button>
      )}
      {showForm && (
        <form onSubmit={handleSave} noValidate>
          <input
            ref={focusRef}
            aria-label="Date"
            type="date"
            value={form.date}
            onChange={(e) => setForm((f) => ({ ...f, date: e.target.value }))}
          />
          {fieldErrors.date && <p role="alert">{fieldErrors.date}</p>}
          <input
            aria-label="Value"
            type="text"
            value={form.value}
            onChange={(e) => setForm((f) => ({ ...f, value: e.target.value }))}
          />
          {fieldErrors.value && <p role="alert">{fieldErrors.value}</p>}
          {formError && <p role="alert">{formError}</p>}
          <button type="submit" disabled={saving}>Save</button>
          <button type="button" onClick={closeForm}>Cancel</button>
        </form>
      )}
    </div>
  );
}

afterEach(cleanup);

describe('useHealthEntryForm', () => {
  it('opens with today date, calls onSave/onSuccess, and closes on truthy result', async () => {
    const onSave = vi.fn().mockResolvedValue({ id: '1', date: '2026-05-01', value: '42' });
    const onSuccess = vi.fn();
    render(<Harness onSave={onSave} onSuccess={onSuccess} />);

    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    expect(screen.getByLabelText('Date').value).toMatch(/^\d{4}-\d{2}-\d{2}$/);

    fireEvent.change(screen.getByLabelText('Value'), { target: { value: '42' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(onSuccess).toHaveBeenCalledWith({ id: '1', date: '2026-05-01', value: '42' }));
    expect(screen.queryByLabelText('Value')).toBeNull();
  });

  it('maps server validation errors and keeps typed input and open form', async () => {
    const err = new Error('Validation failed');
    err.context = { details: [{ path: 'value', message: 'Value out of range' }] };
    const onSave = vi.fn().mockRejectedValueOnce(err);
    render(<Harness onSave={onSave} fallbackError="Could not save" />);

    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    fireEvent.change(screen.getByLabelText('Value'), { target: { value: '999' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    expect(await screen.findByText('Value out of range')).toBeTruthy();
    expect(screen.getByLabelText('Value')).toHaveValue('999');

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByText('Value out of range')).toBeNull();
  });

  it('guards against double-submit while a save is in flight', async () => {
    let resolveSave;
    const onSave = vi.fn().mockReturnValue(new Promise((resolve) => { resolveSave = resolve; }));
    render(<Harness onSave={onSave} />);

    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    const saveBtn = screen.getByRole('button', { name: 'Save' });
    fireEvent.click(saveBtn);
    fireEvent.click(saveBtn);
    expect(onSave).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(saveBtn).toBeDisabled());

    await act(async () => {
      resolveSave({ id: '1' });
    });
    expect(screen.getByRole('button', { name: 'Add' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();
  });

  it('blocks onSave and shows inline field errors when validate returns errors', () => {
    const onSave = vi.fn();
    render(
      <Harness
        validate={(draft) => (!draft.date ? { date: 'Date is required' } : null)}
        onSave={onSave}
      />
    );

    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    fireEvent.change(screen.getByLabelText('Date'), { target: { value: '' } });
    fireEvent.change(screen.getByLabelText('Value'), { target: { value: '123' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    expect(onSave).not.toHaveBeenCalled();
    expect(screen.getByText('Date is required')).toBeTruthy();
    expect(screen.getByLabelText('Value')).toHaveValue('123');
  });
});
