/**
 * Refine the saved design demo. Pick any enabled provider (API, CLI, or TUI),
 * the pins it should look at, an optional gallery or uploaded reference image,
 * and the instructions. The panel under the instructions is the server's exact
 * prompt for those choices, built by the same code as the run.
 */
import { useId, useState } from 'react';
import { ImageIcon, X } from '../icons';
import ProviderModelSelector from '../ProviderModelSelector';
import GalleryImagePicker from '../imageGen/GalleryImagePicker';
import SentPromptPanel from '../media/SentPromptPanel';
import toast from '../ui/Toast';
import useMounted from '../../hooks/useMounted';
import useProviderModels from '../../hooks/useProviderModels';
import useModelInputPreview from '../../hooks/useModelInputPreview';
import { moodBoardItemSrc } from '../../lib/moodBoardItemSrc';
import { previewMoodBoardTasteRefine, refineMoodBoardTaste } from '../../services/apiMoodBoard.js';
import { MOOD_BOARD_REFINE_INSTRUCTIONS_MAX, MOOD_BOARD_REFINE_MAX_PINS } from '../../../../server/lib/moodBoardRefineLimits.js';

const isEnabledProvider = (provider) => provider?.enabled !== false;

/** Image pins whose bytes live on this install: the only ones a model can be shown. */
function refinablePins(board) {
  return (Array.isArray(board?.items) ? board.items : [])
    .filter((item) => item?.type === 'image' && item.id)
    .map((item) => ({ id: item.id, src: moodBoardItemSrc(item), caption: item.caption || '' }))
    .filter((pin) => pin.src && !/^(https?:|data:|blob:)/i.test(pin.src));
}

function PinToggle({ pin, index, picked, disabled, onToggle }) {
  return (
    <button
      type="button"
      onClick={() => onToggle(pin.id)}
      aria-pressed={picked}
      aria-label={`Pin ${index + 1}${pin.caption ? `: ${pin.caption}` : ''}`}
      disabled={disabled}
      className={`relative h-16 w-16 shrink-0 overflow-hidden rounded border-2 disabled:opacity-40 ${picked ? 'border-port-accent' : 'border-port-border hover:border-gray-500'}`}
    >
      <img src={pin.src} alt="" className="h-full w-full object-cover" loading="lazy" />
    </button>
  );
}

export default function MoodBoardDemoRefine({ board, onBoardChange, onDone }) {
  const mountedRef = useMounted();
  const fieldId = useId();
  const [instructions, setInstructions] = useState('');
  const [itemIds, setItemIds] = useState([]);
  const [reference, setReference] = useState(null);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [effort, setEffort] = useState('');
  const [running, setRunning] = useState(false);
  const {
    providers, selectedProviderId, selectedModel, availableModels, setSelectedProviderId, setSelectedModel, loading,
  } = useProviderModels({ filter: isEnabledProvider, withEffort: true, silent: true, preselectDefaults: true });

  const pins = refinablePins(board);
  const pickedIds = itemIds.filter((id) => pins.some((pin) => pin.id === id));
  const trimmed = instructions.trim();
  const request = {
    providerId: selectedProviderId || undefined,
    itemIds: pickedIds,
    instructions: trimmed,
    referenceImage: reference?.filename || null,
  };
  const preview = useModelInputPreview(previewMoodBoardTasteRefine, { boardId: board.id, ...request }, {
    enabled: Boolean(trimmed) && !running,
    revision: board.taste?.extractedAt,
  });
  const sent = preview.preview;

  const togglePin = (id) => setItemIds((current) => (current.includes(id)
    ? current.filter((entry) => entry !== id)
    : [...current, id].slice(0, MOOD_BOARD_REFINE_MAX_PINS)));

  const pickReference = (picked) => {
    if (!picked?.filename) return;
    setReference({ filename: picked.filename, src: picked.thumbnailUrl || picked.previewUrl });
    setPickerOpen(false);
  };

  const refine = async () => {
    if (!trimmed || running) return;
    setRunning(true);
    const updated = await refineMoodBoardTaste(board.id, {
      ...request,
      model: selectedModel || undefined,
      effort: effort || undefined,
    }, { silent: true }).catch((err) => {
      if (mountedRef.current) toast.error(err?.message || 'Could not refine the design demo');
      return null;
    });
    if (!mountedRef.current) return;
    setRunning(false);
    if (!updated?.taste) return;
    onBoardChange(updated);
    setInstructions('');
    toast.success('Design demo refined');
    onDone?.();
  };

  return (
    <div className="space-y-3 rounded-md border border-port-border bg-port-card p-3 text-xs">
      <ProviderModelSelector
        providers={providers}
        selectedProviderId={selectedProviderId}
        selectedModel={selectedModel}
        availableModels={availableModels}
        onProviderChange={setSelectedProviderId}
        onModelChange={setSelectedModel}
        effort={effort}
        onEffortChange={setEffort}
        disabled={running || loading}
      />

      <fieldset className="space-y-1.5">
        <legend className="text-gray-300">
          Pins to look at <span className="text-gray-500">({pickedIds.length} of {MOOD_BOARD_REFINE_MAX_PINS})</span>
        </legend>
        {pins.length ? (
          <div className="flex flex-wrap gap-1.5">
            {pins.map((pin, index) => {
              const picked = pickedIds.includes(pin.id);
              return (
                <PinToggle
                  key={pin.id}
                  pin={pin}
                  index={index}
                  picked={picked}
                  disabled={running || (!picked && pickedIds.length >= MOOD_BOARD_REFINE_MAX_PINS)}
                  onToggle={togglePin}
                />
              );
            })}
          </div>
        ) : (
          <p className="text-gray-500">No local image pins. Localize the board media to show pins to the model.</p>
        )}
      </fieldset>

      <div className="space-y-1.5">
        <span className="block text-gray-300">Reference image <span className="text-gray-500">(optional, not on the board)</span></span>
        <div className="flex flex-wrap items-center gap-2">
          {reference ? (
            <div className="relative h-16 w-16 overflow-hidden rounded border border-port-border">
              <img src={reference.src} alt="Reference" className="h-full w-full object-cover" />
              <button
                type="button"
                onClick={() => setReference(null)}
                disabled={running}
                aria-label="Remove reference image"
                className="port-media-overlay absolute right-0 top-0 flex h-6 w-6 pointer-coarse:min-h-11 pointer-coarse:min-w-11 items-center justify-center rounded-bl"
              >
                <X className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
            </div>
          ) : null}
          <button
            type="button"
            onClick={() => setPickerOpen(true)}
            disabled={running}
            className="flex min-h-[36px] items-center gap-1.5 rounded border border-port-border bg-port-bg px-2.5 text-gray-200 hover:text-white disabled:opacity-50"
          >
            <ImageIcon className="h-3.5 w-3.5" aria-hidden="true" /> {reference ? 'Change' : 'Pick or upload'}
          </button>
        </div>
      </div>

      <div className="space-y-1.5">
        <label htmlFor={`${fieldId}-instructions`} className="block text-gray-300">Instructions</label>
        <textarea
          id={`${fieldId}-instructions`}
          value={instructions}
          onChange={(event) => setInstructions(event.target.value)}
          maxLength={MOOD_BOARD_REFINE_INSTRUCTIONS_MAX}
          rows={4}
          disabled={running}
          placeholder="What to change, and what to take from the picked images"
          className="block w-full rounded border border-port-border bg-port-bg px-2 py-1.5 text-sm text-white outline-none focus:border-port-accent"
        />
      </div>

      {preview.error ? <p role="alert" className="text-port-warning">{preview.error}</p> : null}
      {sent?.imageDelivery === 'files' ? (
        <p className="text-gray-400">{sent.provider?.name || 'This provider'} opens the images as files with its own tools, so it runs with tools on and no fallback provider.</p>
      ) : null}
      {sent ? <SentPromptPanel prompt={trimmed} sentPrompt={sent.sentPrompt} additions={sent.promptAdditions || []} asWrittenText="Sent to the model as written." /> : null}

      <div className="flex flex-wrap justify-end gap-2">
        {onDone ? (
          <button
            type="button"
            onClick={onDone}
            disabled={running}
            className="min-h-[36px] rounded border border-port-border px-3 text-gray-300 hover:text-white disabled:opacity-50"
          >
            Cancel
          </button>
        ) : null}
        <button
          type="button"
          onClick={refine}
          disabled={!trimmed || running || !selectedProviderId}
          className="min-h-[36px] rounded bg-port-accent px-3 text-white hover:bg-port-accent/80 disabled:opacity-50"
        >
          {running ? 'Refining…' : 'Refine demo'}
        </button>
      </div>

      <GalleryImagePicker open={pickerOpen} onClose={() => setPickerOpen(false)} onSelect={pickReference} allowUpload />
    </div>
  );
}
