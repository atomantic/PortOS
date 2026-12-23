// The Media Generation settings drawer shared by Image Gen, Video Gen, Video Timeline and the Storyboard panel.

import { useCallback, useEffect, useState } from 'react';
import Drawer from '../Drawer';
import InlineConfirmRow from '../ui/InlineConfirmRow';
import ListLoadError from '../ui/ListLoadError';
import useSettingsSlice from '../../hooks/useSettingsSlice';
import { videoAudioTrackLimit } from '../../../../server/lib/video/videoTimelineConstraints.js';
import { ImageGenTab } from './ImageGenTab';

const CLEAN = { isDirty: false, saving: false };
const AUDIO_KEY = 'videoAudioTrackLimit';
const INITIAL_AUDIO_FORM = { [AUDIO_KEY]: '' };
const readAudioForm = (settings) => ({
  [AUDIO_KEY]: String(videoAudioTrackLimit(settings)),
});

function AudioTrackLimitSection({ onDirtyStateChange }) {
  const {
    values, saved, set, state, loadError, retry, save, isSaving, saveErrorFor, clearSaveError,
  } = useSettingsSlice({
    read: readAudioForm,
    initial: INITIAL_AUDIO_FORM,
  });

  const audioDirty = state === 'ready' && values[AUDIO_KEY] !== saved[AUDIO_KEY];
  const savingAudio = isSaving(AUDIO_KEY);
  const limit = Number(values[AUDIO_KEY]);
  const validLimit = Number.isSafeInteger(limit) && limit > 0;
  const saveError = saveErrorFor(AUDIO_KEY);

  useEffect(() => {
    onDirtyStateChange?.({ isDirty: audioDirty, saving: savingAudio });
  }, [onDirtyStateChange, audioDirty, savingAudio]);

  useEffect(() => () => onDirtyStateChange?.(CLEAN), [onDirtyStateChange]);

  if (state === 'load-failed') {
    return <ListLoadError what="video editing settings" error={loadError} onRetry={retry} />;
  }

  return (
    <section
      aria-labelledby="media-video-editing-heading"
      className="min-w-0 rounded-xl border border-port-border bg-port-card p-4 sm:p-5"
    >
      <h3 id="media-video-editing-heading" className="mb-2 text-base font-semibold text-port-text">Video editing</h3>
      <p className="mb-3 text-sm text-port-text-muted" id="audio-limit-note">
        Applies to Film, Music Video and Video Timeline on this instance. A lower limit keeps existing tracks and only restricts new ones.
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <label htmlFor="video-audio-limit" className="text-sm">Audio track limit</label>
        <input
          id="video-audio-limit"
          type="number"
          min="1"
          step="1"
          value={values[AUDIO_KEY]}
          disabled={state !== 'ready' || savingAudio}
          className="min-h-10 w-28 rounded border border-port-border bg-port-bg px-3 text-sm disabled:opacity-50"
          aria-describedby="audio-limit-note"
          aria-invalid={state === 'ready' && !validLimit}
          onChange={e => { set(AUDIO_KEY, e.target.value); clearSaveError(AUDIO_KEY); }}
        />
        <button
          type="button"
          className="port-btn"
          disabled={state !== 'ready' || !audioDirty || !validLimit || savingAudio}
          onClick={() => save({
            scope: AUDIO_KEY,
            fields: [AUDIO_KEY],
            patch: () => ({ videoAudioTrackLimit: limit }),
            normalize: submitted => ({ ...submitted, videoAudioTrackLimit: String(limit) }),
            successMessage: 'Audio track limit saved',
            failureLabel: 'Could not save audio track limit',
          })}
        >
          {savingAudio ? 'Saving…' : 'Save track limit'}
        </button>
      </div>
      {state === 'ready' && !validLimit && (
        <p className="mt-2 text-sm text-port-warning">Enter a positive whole number.</p>
      )}
      {saveError && <p role="alert" className="mt-2 text-sm text-port-error">{saveError}</p>}
    </section>
  );
}

// Closing the drawer only changes a search param, which the router guard inside ImageGenTab ignores,
// so the drawer guards its own dismissal: while any form is dirty or saving, Esc and the backdrop are
// inert; the X waits out a save (a failed save keeps the edits) and asks before dropping dirty edits.
export default function MediaSettingsDrawer({ open, onClose, title = 'Media Generation Settings' }) {
  const [imageGenState, setImageGenState] = useState(CLEAN);
  const [videoEditingState, setVideoEditingState] = useState(CLEAN);
  const [confirming, setConfirming] = useState(false);
  const isDirty = imageGenState.isDirty || videoEditingState.isDirty;
  const saving = imageGenState.saving || videoEditingState.saving;
  const guarded = isDirty && !saving;
  const dismissBlocked = isDirty || saving;

  const handleImageGenDirtyChange = useCallback((next) => {
    setImageGenState(next);
  }, []);

  const handleVideoEditingDirtyChange = useCallback((next) => {
    setVideoEditingState(next);
  }, []);

  useEffect(() => {
    if (!isDirty) setConfirming(false);
  }, [isDirty]);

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
          question="Discard unsaved media settings?"
          confirmText="Discard"
          cancelText="Keep editing"
          onConfirm={() => { setConfirming(false); onClose(); }}
          onCancel={() => setConfirming(false)}
          autoFocus
        />
      ) : null}
    >
      <div className="space-y-6">
        <AudioTrackLimitSection onDirtyStateChange={handleVideoEditingDirtyChange} />
        <ImageGenTab onDirtyStateChange={handleImageGenDirtyChange} />
      </div>
    </Drawer>
  );
}
