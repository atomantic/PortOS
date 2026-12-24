/**
 * Lightweight accessible data table primitives (WCAG 2.2 SC 1.3.1).
 *
 * Enforces an accessible table name (`caption`, `ariaLabel`, or `ariaLabelledBy`)
 * and defaults header cells to `scope="col"` while leaving layout, scroll
 * wrappers, and styling caller-owned so adopting an existing table is a lossless
 * swap.
 */

const VALID_SCOPES = new Set(['col', 'row', 'colgroup', 'rowgroup']);

const hasText = (value) => typeof value === 'string' && value.trim().length > 0;

/**
 * Accessible `<table>` primitive requiring `caption`, `ariaLabel`, or `ariaLabelledBy`.
 *
 * @param {object} props
 * @param {string} [props.caption] - Accessible table caption (rendered visually hidden unless `visibleCaption` is true).
 * @param {boolean} [props.visibleCaption=false] - Show `caption` visually above the table instead of `sr-only`.
 * @param {string} [props.captionClassName=''] - Extra classes for a visible caption.
 * @param {string} [props.ariaLabel] - Accessible name when no caption or heading is linked.
 * @param {string} [props.ariaLabelledBy] - Element ID of an existing heading that names the table.
 * @param {string} [props.className=''] - Caller-owned table classes.
 * @param {import('react').ReactNode} props.children - Table sections (`thead`, `tbody`, `tfoot`).
 */
export function DataTable({
  caption,
  visibleCaption = false,
  captionClassName = '',
  ariaLabel,
  ariaLabelledBy,
  className = '',
  children,
  ...rest
}) {
  const hasCaption = hasText(caption);
  const resolvedAriaLabel = ariaLabel ?? rest['aria-label'];
  const resolvedAriaLabelledBy = ariaLabelledBy ?? rest['aria-labelledby'];
  const hasAccessibleName = hasCaption || hasText(resolvedAriaLabel) || hasText(resolvedAriaLabelledBy);

  if (!hasAccessibleName && import.meta.env?.MODE !== 'production') {
    throw new Error('DataTable requires a non-empty caption, ariaLabel, or ariaLabelledBy prop (WCAG 2.2 SC 1.3.1).');
  }

  const captionClasses = visibleCaption
    ? `text-left text-xs text-port-text-muted pb-2 ${captionClassName}`.trim()
    : 'sr-only';

  return (
    <table
      {...rest}
      className={className || undefined}
      aria-label={resolvedAriaLabel}
      aria-labelledby={resolvedAriaLabelledBy}
    >
      {hasCaption ? <caption className={captionClasses}>{caption}</caption> : null}
      {children}
    </table>
  );
}

/**
 * Semantic `<thead>` wrapper paired with `DataTable`.
 */
export function DataTableHead({ className = '', children, ...rest }) {
  return (
    <thead {...rest} className={className || undefined}>
      {children}
    </thead>
  );
}

/**
 * Semantic `<th>` wrapper defaulting `scope="col"` and supporting `scope="row"`.
 */
export function DataTableHeaderCell({ scope = 'col', className = '', children, ...rest }) {
  const resolvedScope = VALID_SCOPES.has(scope) ? scope : 'col';
  return (
    <th {...rest} scope={resolvedScope} className={className || undefined}>
      {children}
    </th>
  );
}

export default DataTable;
