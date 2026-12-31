import { useRef, useState } from 'react';
import useSwapFocus from '../../hooks/useSwapFocus.js';
import { localDateKey } from '../../lib/formatters.js';
import { mapHealthValidationErrors } from './mapHealthValidationErrors.js';

/**
 * Shared inline health-entry form state machine with keyboard focus handoff,
 * double-submit protection, and structured server validation error mapping.
 */
export function useHealthEntryForm({
  initialForm,
  validate,
  onSave,
  onSuccess,
  fallbackError = 'Failed to save entry',
  fields,
}) {
  const [showForm, setShowForm] = useState(false);
  const focusRef = useSwapFocus(showForm);
  const [form, setForm] = useState(initialForm);
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const [fieldErrors, setFieldErrors] = useState({});
  const [formError, setFormError] = useState(null);

  const openForm = () => {
    setForm({ ...initialForm, date: localDateKey() });
    setFieldErrors({});
    setFormError(null);
    setShowForm(true);
  };

  const closeForm = () => {
    setShowForm(false);
    setForm(initialForm);
    setFieldErrors({});
    setFormError(null);
  };

  const handleSave = async (e) => {
    e?.preventDefault?.();
    if (savingRef.current) return;
    setFieldErrors({});
    setFormError(null);
    const validationErrors = validate?.(form);
    if (validationErrors && Object.keys(validationErrors).length > 0) {
      setFieldErrors(validationErrors);
      return;
    }
    savingRef.current = true;
    setSaving(true);
    try {
      const created = await onSave(form);
      if (created) {
        onSuccess?.(created);
        closeForm();
      }
    } catch (err) {
      const mapped = mapHealthValidationErrors(
        err,
        fields ?? Object.keys(initialForm),
        fallbackError,
      );
      setFieldErrors(mapped.fieldErrors);
      setFormError(mapped.formError);
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };

  return {
    showForm,
    focusRef,
    form,
    setForm,
    saving,
    fieldErrors,
    formError,
    openForm,
    closeForm,
    handleSave,
  };
}
