import { useNavigate } from '../../lib/router/index.js';
import { useAsyncAction } from '../../hooks/useAsyncAction';
import { deleteCodeAnimationProject } from '../../services/apiCodeAnimation.js';
import InlineConfirmRow from '../ui/InlineConfirmRow';
import toast from '../ui/Toast';

/** Asks before a film or package project is deleted, says what stays, then returns to Productions. */
export default function DeleteProductionConfirm({ id, title, onCancel, returnFocusRef }) {
  const navigate = useNavigate();
  const [remove, removing] = useAsyncAction(async () => {
    await deleteCodeAnimationProject(id, { silent: true });
    toast.success(`Deleted ${title}`);
    navigate('/code-animation/production', { replace: true });
  }, { errorMessage: 'Could not delete the production' });
  return <InlineConfirmRow autoFocus dismissOnEscape returnFocusRef={returnFocusRef} aria-label={`Confirm deleting ${title}`}
    question={`Delete "${title}"? Its source and renders go to the Trash.`}
    description="Finished videos in Media History, its soundtrack, Catalog items and Music Video copies are kept."
    confirmText={removing ? 'Deleting…' : 'Delete'} confirmDisabled={removing} cancelDisabled={removing} onConfirm={remove} onCancel={onCancel} />;
}
