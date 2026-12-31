import { Trash2 } from '../icons';
import CollapsibleListItem from '../ui/CollapsibleListItem';
import ConfirmButtonPair from '../ui/ConfirmButtonPair';

/**
 * Collapsible health log row with an inline 44px delete trigger and
 * `ConfirmButtonPair` confirmation prompt. Accepts either standard row
 * children or a render function `(deleteControl) => ReactNode` for custom
 * multi-column row layouts.
 */
export default function DeletableHealthRow({
  spacing = '0.25rem',
  removing,
  onExited,
  canDelete = true,
  confirming,
  deleteLabel,
  onRequestDelete,
  onCancelDelete,
  onConfirmDelete,
  rowClassName = 'flex items-center justify-between gap-2',
  children,
}) {
  const deleteControl = canDelete ? (
    confirming ? (
      <ConfirmButtonPair
        prompt="Delete?"
        confirmIcon={Trash2}
        ariaLabel={`Confirm delete ${deleteLabel}`}
        onConfirm={onConfirmDelete}
        onCancel={onCancelDelete}
      />
    ) : (
      <button
        type="button"
        onClick={onRequestDelete}
        className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center p-1 text-gray-600 hover:text-port-error transition-colors"
        aria-label={`Delete ${deleteLabel}`}
      >
        <Trash2 size={14} />
      </button>
    )
  ) : null;

  return (
    <CollapsibleListItem spacing={spacing} removing={removing} onExited={onExited}>
      {typeof children === 'function' ? (
        children(deleteControl)
      ) : (
        <div className={rowClassName}>
          {children}
          {deleteControl}
        </div>
      )}
    </CollapsibleListItem>
  );
}
