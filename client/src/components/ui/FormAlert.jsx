// Renders a form-level validation or submission alert with an explicit id for aria-describedby binding.

/**
 * Lightweight form-level alert container that pairs with `<form aria-describedby={id}>`
 * or a control's `aria-describedby={id}` (WCAG 2.2 SC 3.3.1 / SC 1.3.1).
 *
 * Styling is caller-owned via `className` so migrating legacy forms is a lossless swap.
 *
 * @param {string} [id] - Element ID referenced by `aria-describedby` on the form or invalid control.
 * @param {string} [role='alert'] - Live region role (defaults to "alert").
 * @param {string} [as='div'] - Host element tag ("div" or "p").
 * @param {string} [className] - Caller-owned utility classes.
 * @param {import('react').ReactNode} children - Alert message content.
 */
export function FormAlert({
  id,
  role = 'alert',
  as = 'div',
  className = 'text-sm text-port-error',
  children,
  ...rest
}) {
  if (children == null || children === '' || children === false) return null;
  const Tag = as;
  return (
    <Tag id={id} role={role} className={className} {...rest}>
      {children}
    </Tag>
  );
}

export default FormAlert;
