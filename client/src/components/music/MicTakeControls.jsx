/** MicTakeControls — the record, stop, save-again and discard buttons of a `useMicTake` recording. */

import { Mic, Square } from '../icons';
import UnsavedChangesConfirm from '../ui/UnsavedChangesConfirm';
import useSwapFocus from '../../hooks/useSwapFocus.js';
import { formatTimecode } from '../../lib/formatters';
import { GHOST_BTN, PRIMARY_BTN } from './designerStyles';

export default function MicTakeControls({ mic, disabled = false, onDiscard = mic.discard }) {
  const { recording, take, unsaved, saving } = mic;
  const canDiscard = unsaved && !saving;
  const recordRef = useSwapFocus(canDiscard);
  const press = () => {
    if (recording) mic.stop();
    else if (take) mic.retry();
    else mic.start();
  };
  let label = 'Record microphone';
  if (recording) label = 'Stop recording';
  else if (saving) label = 'Saving the recording…';
  else if (take) label = mic.tried ? 'Save the recording again' : 'Save the recording';

  return (
    <>
      {mic.supported ? (
        <div className="flex flex-wrap gap-2">
          {/* One button for every step, so it keeps keyboard focus from the start to the saved take. */}
          <button ref={recordRef} type="button" className={unsaved ? PRIMARY_BTN : GHOST_BTN} disabled={!unsaved && disabled} aria-disabled={saving || undefined} onClick={press}>
            {recording ? <Square className="h-4 w-4" /> : <Mic className="h-4 w-4" />} {label}
          </button>
          {recording && <span className="self-center text-xs tabular-nums text-port-text-muted">{formatTimecode(mic.elapsed)}</span>}
          {canDiscard && <button type="button" className={GHOST_BTN} onClick={onDiscard}>Discard</button>}
        </div>
      ) : <p className="text-xs text-gray-500">This browser cannot record audio.</p>}
      {recording && <p role="status" className="text-xs text-port-error">Recording…</p>}
      {mic.error && <p role="alert" className="text-xs text-port-error">{mic.error}</p>}
      <UnsavedChangesConfirm
        guard={mic.guard}
        when={!saving}
        question="Leave and discard the microphone recording?"
        label="Discard the microphone recording"
        cancelText="Stay"
        onDiscard={mic.guard.proceed}
      />
    </>
  );
}
