import { useId, useState } from 'react';
import { Loader2, Wrench } from '../icons';
import Drawer from '../Drawer';
import LimitedTextarea, { isTextOverLimit } from '../ui/LimitedTextarea';
import ProviderModelSelector from '../ProviderModelSelector';
import useRunWithPicker from '../../hooks/useRunWithPicker.js';
import { setupAppProject } from '../../services/apiApps.js';
import { isNonPm2App } from './constants';

const SETUP_NOTES_PLACEHOLDER =
  "Optional instructions, e.g. 'no external API keys, use Docker MariaDB'. By default, the agent runs basic local setup, uses local Docker for backing services if needed, and skips external API keys.";

/**
 * Compact drawer for queueing an opt-in agent-driven local project setup task
 * from an app's Overview tab. Mount only while open so provider loading runs
 * on demand and form inputs reset cleanly between runs.
 */
export default function ProjectSetupDrawer({ open, app, onClose, onQueued }) {
  const picker = useRunWithPicker({ preselectDefaults: false });
  const { effort: _effort, onEffortChange: _onEffortChange, ...selectorProps } = picker.selectorProps;
  const runnable = !isNonPm2App(app);

  const notesId = useId();
  const startCheckboxId = useId();
  const errorId = useId();

  const [notes, setNotes] = useState('');
  const [startAfterSetup, setStartAfterSetup] = useState(runnable);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState('');
  const notesOverLimit = isTextOverLimit(notes, 1000);

  const handleSubmit = async (e) => {
    e.preventDefault();
    setSubmitting(true);
    setSubmitError('');

    const trimmedNotes = notes.trim();
    const payload = {
      ...(trimmedNotes ? { notes: trimmedNotes } : {}),
      ...(picker.pin.provider ? { providerId: picker.pin.provider } : {}),
      ...(picker.pin.model ? { model: picker.pin.model } : {}),
      startAfterSetup: runnable && startAfterSetup,
    };

    const result = await setupAppProject(app.id, payload, { silent: true }).catch((err) => {
      setSubmitError(err.message || 'Failed to queue project setup');
      return null;
    });
    setSubmitting(false);
    if (result?.task) onQueued?.(result.task);
  };

  return (
    <Drawer
      open={open}
      onClose={onClose}
      title="Setup Project"
      subtitle={app.name}
      size="md"
      closeOnBackdrop={false}
    >
      <form
        onSubmit={handleSubmit}
        aria-describedby={submitError ? errorId : undefined}
        className="space-y-5"
      >
        <p className="text-sm text-port-text-muted">
          Queues an agent task to inspect setup docs, install dependencies, provision local backing services, and record PortOS launch configuration without modifying tracked repository files.
        </p>

        <section className="space-y-2">
          <div className="text-xs text-port-text-muted uppercase tracking-wide">Agent</div>
          <ProviderModelSelector {...selectorProps} disabled={submitting} />
        </section>

        <div>
          <label htmlFor={notesId} className="block text-sm text-port-text-muted mb-1">
            Setup notes (optional)
          </label>
          <LimitedTextarea
            id={notesId}
            value={notes}
            onChange={(e) => setNotes(e.target.value)}
            limit={1000}
            rows={4}
            disabled={submitting}
            placeholder={SETUP_NOTES_PLACEHOLDER}
            className="w-full px-3 py-2 bg-port-bg border border-port-border rounded-lg text-port-text text-sm focus:border-port-accent focus:outline-hidden"
          />
          <p className="text-xs text-port-text-muted mt-1">
            Default: basic local setup, no external API keys, local Docker DB if needed.
          </p>
        </div>

        {runnable && (
          <label htmlFor={startCheckboxId} className="flex items-start gap-2 cursor-pointer select-none">
            <input
              id={startCheckboxId}
              type="checkbox"
              checked={startAfterSetup}
              disabled={submitting}
              onChange={(e) => setStartAfterSetup(e.target.checked)}
              className="mt-0.5 w-4 h-4 rounded border-port-border bg-port-bg text-port-accent focus:ring-port-accent focus:ring-offset-0"
            />
            <span className="text-sm text-port-text">
              Start and verify app after setup
            </span>
          </label>
        )}

        {submitError && (
          <p id={errorId} role="alert" className="text-xs text-port-error">
            {submitError}
          </p>
        )}

        <div className="flex items-center justify-end gap-2 pt-2">
          <button
            type="button"
            onClick={onClose}
            disabled={submitting}
            className="port-btn port-btn-secondary min-h-[44px]"
          >
            Cancel
          </button>
          <button
            type="submit"
            disabled={submitting || notesOverLimit}
            className="port-btn port-btn-primary inline-flex items-center gap-1.5 min-h-[44px]"
          >
            {submitting ? <Loader2 size={14} className="animate-spin" /> : <Wrench size={14} />}
            {submitting ? 'Queueing...' : 'Queue Setup'}
          </button>
        </div>
      </form>
    </Drawer>
  );
}
