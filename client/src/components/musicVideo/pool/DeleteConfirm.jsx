import InlineConfirmRow from '../../ui/InlineConfirmRow.jsx';
import { formatCount } from '../../../lib/formatters.js';

/** Inline "Delete … from the media library?" with Yes, delete and Keep. */
export default function DeleteConfirm({ count, noun, working, inUse = null, onConfirm, onCancel, returnFocusRef }) {
  return (
    <InlineConfirmRow
      question={inUse || `Delete ${count === 1 ? `this ${noun}` : `${formatCount(count)} ${noun}s`} from the media library? Files move to the Trash on the PortOS host.`}
      confirmText={inUse ? 'Delete anyway' : 'Yes, delete'}
      cancelText="Keep"
      confirmDisabled={working}
      cancelDisabled={working}
      autoFocus
      dismissOnEscape
      returnFocusRef={returnFocusRef}
      onConfirm={onConfirm}
      onCancel={onCancel}
    />
  );
}
