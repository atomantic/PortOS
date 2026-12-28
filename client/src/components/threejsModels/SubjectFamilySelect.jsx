import { resolveFamilyId } from '../../hooks/useThreejsModelFamilies';

/**
 * Subject-family picker, shared by the create form and the workspace so the two
 * cannot drift on labelling or on what an empty taxonomy does. Renders nothing
 * while the taxonomy is loading or when it served no families. A failed read
 * shows a one-line notice with Retry, so the missing control is explained
 * rather than silently absent; generation still works without a family.
 */
export default function SubjectFamilySelect({
  id,
  families,
  status,
  onRetry,
  value: requestedValue,
  onChange,
  disabled = false,
  optional = false,
  showDescription = false,
  className = '',
}) {
  if (status === 'error') {
    return (
      <div className={`flex items-center gap-2 text-xs text-gray-400 ${className}`} role="alert">
        <span>Subject families failed to load.</span>
        {onRetry && (
          <button
            type="button"
            onClick={onRetry}
            className="rounded border border-port-border px-2 py-0.5 text-gray-200 hover:border-port-accent hover:text-white focus:border-port-accent focus:outline-hidden"
          >
            Retry
          </button>
        )}
      </div>
    );
  }
  // Returning null (rather than an empty wrapper) is why the spacing lives on
  // this element: a caller's own margin div would leave a visible gap where the
  // picker isn't.
  if (status !== 'ready' || families.length === 0) return null;
  // Never hand the select a value it has no option for — see resolveFamilyId.
  const value = resolveFamilyId(families, requestedValue);
  const description = families.find((option) => option.id === value)?.description;
  return (
    <div className={className}>
      <label htmlFor={id} className="mb-1 block text-xs text-gray-400">
        Subject family {optional && <span className="text-gray-600">(optional)</span>}
      </label>
      <select
        id={id}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        disabled={disabled}
        className="w-full rounded-lg border border-port-border bg-port-bg px-3 py-2 text-sm text-white focus:border-port-accent focus:outline-hidden disabled:opacity-50"
      >
        {families.map((option) => (
          <option key={option.id} value={option.id}>{option.label}</option>
        ))}
      </select>
      {showDescription && description && (
        <p className="mt-1 text-xs text-gray-500">{description}</p>
      )}
    </div>
  );
}
