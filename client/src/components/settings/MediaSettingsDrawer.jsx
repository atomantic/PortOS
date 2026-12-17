// The Media Generation settings drawer shared by Image Gen, Video Gen and the Storyboard panel.

import { useCallback, useState } from 'react';
import Drawer from '../Drawer';
import InlineConfirmRow from '../ui/InlineConfirmRow';
import { ImageGenTab } from './ImageGenTab';

const CLEAN = { isDirty: false, saving: false };

// Closing the drawer only changes a search param, which the router guard inside ImageGenTab ignores,
// so the drawer guards its own dismissal: while the form is dirty, Esc and the backdrop are inert and
// the X asks before the tab unmounts and drops the edits.
export default function MediaSettingsDrawer({ open, onClose, title = 'Media Generation Settings' }) {
  const [{ isDirty, saving }, setFormState] = useState(CLEAN);
  const [confirming, setConfirming] = useState(false);
  const guarded = isDirty && !saving;

  const handleDirtyChange = useCallback((next) => {
    setFormState(next);
    if (!next.isDirty) setConfirming(false);
  }, []);

  const requestClose = () => {
    if (guarded) setConfirming(true);
    else onClose();
  };

  return (
    <Drawer
      open={open}
      onClose={requestClose}
      title={title}
      size="lg"
      closeOnEsc={!guarded}
      closeOnBackdrop={!guarded}
      beforeBody={confirming && guarded ? (
        <InlineConfirmRow
          className="shrink-0"
          variant="separator"
          question="Discard unsaved image generation settings?"
          confirmText="Discard"
          cancelText="Keep editing"
          onConfirm={() => { setConfirming(false); onClose(); }}
          onCancel={() => setConfirming(false)}
          autoFocus
        />
      ) : null}
    >
      <ImageGenTab onDirtyStateChange={handleDirtyChange} />
    </Drawer>
  );
}
