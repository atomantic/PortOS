import { useId } from 'react';
import { updateCosConfig } from '../../services/apiAgents.js';
import toast from '../ui/Toast';
import { useSaveQueue } from '../../hooks/useSaveQueue.js';
import useMindConfigDraft from './mind/useMindConfigDraft.js';
import MindDraftServerChanged from './mind/MindDraftServerChanged.jsx';

const MIN_RETENTION_TURNS = 0;
const MAX_RETENTION_TURNS = 20;
const DEFAULT_RETENTION_TURNS = 3;

const exposureSettings = (capabilities) => ({
  retentionTurns: clampRetentionTurns(capabilities?.toolExposureRetentionTurns ?? DEFAULT_RETENTION_TURNS),
  allSchemas: capabilities?.toolExposureAllSchemas === true,
});

const clampRetentionTurns = (value) => {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return DEFAULT_RETENTION_TURNS;
  return Math.min(MAX_RETENTION_TURNS, Math.max(MIN_RETENTION_TURNS, Math.round(parsed)));
};

/**
 * Progressive tool exposure settings (#7624): how many extra user turns an
 * activated tool family stays at full schema, and the all-schemas escape
 * hatch that reproduces the pre-#7624 behavior for debugging. Neither field
 * changes what the mind is ALLOWED to do — only what it is shown each turn.
 * `onSaved(patch)` gets the saved fields only: a grant can be saved at the same time.
 */
export default function PersistentMindToolExposureControls({
  capabilities,
  disabled = false,
  onSaved,
}) {
  const idPrefix = useId();
  const form = useMindConfigDraft({ id: 'toolExposure', server: exposureSettings(capabilities) });
  const { retentionTurns, allSchemas } = form.values;
  // Both controls stay on during a save: the tap that leaves the retention field also presses the checkbox.
  const queue = useSaveQueue(capabilities, async (patch, current) => {
    try {
      await updateCosConfig({ persistentMindCapabilities: patch }, { silent: true });
      onSaved?.(patch);
      return { ...current, ...patch };
    } catch (error) {
      toast.error(error.message);
      return null;
    }
  });

  // `field` is the one draft key this save owns, so an unsaved edit to the other field stays dirty.
  const save = (patch, field, { successMessage }) => form.runSave(async () => {
    const [key] = Object.keys(field);
    const previous = form.values[key];
    form.set(key, field[key]);
    if (await queue.save(() => patch)) {
      form.markFieldsSaved(field);
      toast.success(successMessage);
    } else {
      form.set(key, (shown) => (shown === field[key] ? previous : shown));
    }
  });

  const retentionId = `${idPrefix}-retention`;
  const allSchemasId = `${idPrefix}-all-schemas`;

  return (
    <div className="space-y-4 border-t border-port-border pt-4">
      <MindDraftServerChanged draft={form} />
      <div>
        <p className="text-sm text-port-text">Progressive tool exposure</p>
        <p className="mt-0.5 text-xs text-port-text-muted">Most schemas stay as a one-line index until the mind activates that family. Grants above still decide what it may call.</p>
      </div>
      <div className="flex items-start justify-between gap-4">
        <div>
          <label htmlFor={retentionId} className="text-sm text-port-text">Retention window (extra turns)</label>
          <p className="mt-0.5 text-xs text-port-text-muted">Extra turns a family stays expanded. 0 keeps only the activating turn.</p>
        </div>
        <input
          id={retentionId}
          type="number"
          min={MIN_RETENTION_TURNS}
          max={MAX_RETENTION_TURNS}
          step={1}
          value={retentionTurns}
          disabled={disabled || allSchemas}
          onChange={(event) => form.set('retentionTurns', clampRetentionTurns(event.target.value))}
          onBlur={() => {
            if (retentionTurns === exposureSettings(queue.value).retentionTurns) return;
            save({ toolExposureRetentionTurns: retentionTurns }, { retentionTurns }, { successMessage: `Tool retention window set to ${retentionTurns} turn${retentionTurns === 1 ? '' : 's'}` });
          }}
          className="w-20 rounded border border-port-border bg-port-bg px-2 py-1 text-sm text-port-text disabled:opacity-50"
        />
      </div>
      <div className="flex items-start justify-between gap-4">
        <div>
          <label htmlFor={allSchemasId} className="text-sm text-port-text">Send every schema on every turn</label>
          <p className="mt-0.5 text-xs text-port-text-muted">Debug only. Sends every granted schema on each turn.</p>
        </div>
        <input
          id={allSchemasId}
          type="checkbox"
          checked={allSchemas}
          disabled={disabled}
          onChange={(event) => {
            const next = event.target.checked;
            save({ toolExposureAllSchemas: next }, { allSchemas: next }, { successMessage: `Full-schema exposure ${next ? 'enabled' : 'disabled'}` });
          }}
          className="mt-1 h-4 w-4 accent-port-accent disabled:opacity-50"
        />
      </div>
    </div>
  );
}
