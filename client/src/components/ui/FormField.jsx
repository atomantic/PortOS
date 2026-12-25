// Associates form controls with a label, hint, and validation error using label, hint, error, and children.

import { useId, Children, cloneElement, isValidElement } from 'react';

/**
 * Accessible config-form field wrapper.
 *
 * Generates a stable id via `useId()` and wires the `<label htmlFor>` to the
 * first child input/select/textarea's `id`, so clicking the label focuses the
 * field and screen readers announce the association (the repo's
 * "form labels need htmlFor/id pairing" convention).
 *
 * Styling is caller-owned so migrating an existing field is a lossless swap:
 * pass `className` for the wrapper and `labelClassName` to match the field's
 * current label classes. If the first child already has an `id`, that id wins
 * and the label points at it; otherwise the generated id is injected — either
 * way the label/control association holds.
 *
 * @param {string} label - Visible label text.
 * @param {import('react').ReactNode} [hint] - Optional hint rendered between label and field.
 * @param {import('react').ReactNode} [error] - Optional validation error rendered below the field and linked via aria-describedby and aria-invalid.
 * @param {string | null} [errorRole='alert'] - ARIA role for the error element (defaults to "alert").
 * @param {import('react').ReactNode} children - The field control(s); the first element is bound to the label.
 * @param {string} [className] - Wrapper div className.
 * @param {string} [labelClassName] - Label className (defaults to the common config-form label style).
 * @param {string} [errorClassName] - Optional error paragraph className override.
 */
export function FormField({
  label,
  hint,
  error,
  errorRole = 'alert',
  children,
  className = '',
  labelClassName = 'block text-sm text-port-text-muted mb-1',
  errorClassName,
  compact = false,
}) {
  const generatedId = useId();
  // A hint or error only earns an id when it will actually render; otherwise
  // aria-describedby would point at an element that is never in the DOM.
  const hasHint = hint != null && hint !== '' && hint !== false;
  const hintId = hasHint ? `${generatedId}-hint` : null;
  const hasError = typeof error === 'string' ? error.trim() !== '' : (error != null && error !== false);
  const errorId = hasError ? `${generatedId}-error` : null;

  // The label must point at whatever id the first control actually has: reuse
  // the child's own id when present, otherwise inject the generated one.
  //
  // Keep the `cloneElement(child, { id: controlId, ... })` literal intact: the
  // tree-wide scanner in client/src/test/guards/a11y/controlNames.test.js proves this wrapper names its
  // child by matching that exact shape, and a props object built in a variable
  // is invisible to it (#7525).
  let controlId = generatedId;
  const augmented = Children.map(children, (child, i) => {
    if (i !== 0 || !isValidElement(child)) return child;
    // Preserve any description the caller already declared and append ours.
    const existingDescribedBy = child.props['aria-describedby'];
    const extraIds = [hintId, errorId].filter(Boolean);
    const describedBy = extraIds.length > 0
      ? [existingDescribedBy?.trim(), ...extraIds].filter(Boolean).join(' ')
      : existingDescribedBy;
    const existingInvalid = child.props['aria-invalid'];
    const ariaInvalid = existingInvalid !== undefined ? existingInvalid : (hasError ? 'true' : undefined);
    if (child.props.id) {
      controlId = child.props.id;
      if (describedBy === existingDescribedBy && ariaInvalid === existingInvalid) return child;
      return cloneElement(child, { 'aria-describedby': describedBy, 'aria-invalid': ariaInvalid });
    }
    return cloneElement(child, { id: controlId, 'aria-describedby': describedBy, 'aria-invalid': ariaInvalid });
  });

  return (
    <div className={className}>
      {label != null && <label htmlFor={controlId} className={compact ? 'block text-xs uppercase tracking-wider text-port-text-subtle mb-1' : labelClassName}>{label}</label>}
      {hasHint && <p id={hintId} className={compact ? 'block text-[11px] text-port-text-subtle mt-1' : 'text-xs text-port-text-subtle mb-1'}>{hint}</p>}
      {augmented}
      {hasError && (
        <p
          id={errorId}
          role="alert"
          {...(errorRole !== 'alert' ? { role: errorRole || undefined } : {})}
          className={errorClassName ?? (compact ? 'block text-[11px] text-port-error mt-1' : 'text-sm text-port-error mt-1')}
        >
          {error}
        </p>
      )}
    </div>
  );
}

export default FormField;
