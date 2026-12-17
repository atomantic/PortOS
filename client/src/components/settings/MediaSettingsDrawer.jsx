// The Media Generation settings drawer shared by Image Gen, Video Gen and the Storyboard panel.

import { useCallback, useState } from 'react';
import Drawer from '../Drawer';
import InlineConfirmRow from '../ui/InlineConfirmRow';
import { ImageGenTab } from './ImageGenTab';

const CLEAN = { isDirty: false, saving: false };

// Closing the drawer only changes a search param, which the router guard inside ImageGenTab ignores,
// so the drawer guards its own dismissal: while the form is dirty or saving, Esc and the backdrop are
// inert; the X waits out a save (a failed save keeps the edits) and asks before dropping dirty edits.
export default function MediaSettingsDrawer({ open, onClose, title = 'Media Generation Settings' }) {
  const [{ isDirty, saving }, setFormState] = useState(CLEAN);
  const [confirming, setConfirming] = useState(false);
  const guarded = isDirty && !saving;
  const dismissBlocked = isDirty || saving;

  const handleDirtyChange = useCallback((next) => {
    setFormState(next);
    if (!next.isDirty) setConfirming(false);
  }, []);

  const requestClose = () => {
    if (saving) return;
    if (guarded) setConfirming(true);
    else onClose();
  };

  return (
    <Drawer
      open={open}
      onClose={requestClose}
      title={title}
      size="lg"
      closeOnEsc={!dismissBlocked}
      closeOnBackdrop={!dismissBlocked}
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
