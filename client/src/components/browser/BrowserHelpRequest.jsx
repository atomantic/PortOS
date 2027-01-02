import { useState } from 'react';
import useMounted from '../../hooks/useMounted';
import { useSocketResource } from '../../hooks/useSocketResource';
import { resolveReviewQueueItem } from '../../services/apiReview.js';
import { getBrowserHelpRequests } from '../../services/apiSystem.js';
import Banner from '../ui/Banner';
import toast from '../ui/Toast';

const EVENTS = ['notifications:added', 'notifications:updated', 'notifications:removed', 'notifications:cleared'];

/** Why PortOS or an agent needs the user on this tab, as plain text, and Done to report back. */
export default function BrowserHelpRequest({ targetId, control }) {
  const [saving, setSaving] = useState(false);
  const mountedRef = useMounted();
  const { data, updateData } = useSocketResource(
    () => getBrowserHelpRequests({ silent: true, hostControlOptional: true }), { events: EVENTS },
  );
  const request = data?.find((entry) => entry.targetId === targetId && entry.status === 'waiting');
  if (!request) return null;

  const controlling = control?.holder === 'you';

  const finish = async () => {
    setSaving(true);
    const handoff = control?.captureHandoff?.();
    if (handoff?.controlId && control?.releaseHandoff) {
      const released = await control.releaseHandoff(handoff);
      if (!mountedRef.current) return;
      if (!released) {
        setSaving(false);
        toast.error('Could not release tab control. Try stopping control before marking done.');
        return;
      }
    }
    const saved = await resolveReviewQueueItem(`browser-tab:${targetId}`, { operation: 'complete' }).catch(() => null);
    if (!mountedRef.current) return;
    if (!saved) {
      setSaving(false);
      return;
    }
    if (handoff && !handoff.controlId && control?.releaseHandoff) {
      const settled = await control.releaseHandoff(handoff);
      if (!mountedRef.current) return;
      if (!settled) {
        setSaving(false);
        toast.error('Could not release tab control. Click Stop controlling before leaving.');
        return;
      }
    }
    setSaving(false);
    updateData((requests) => requests?.map((entry) => (entry.targetId === targetId ? { ...entry, status: 'done' } : entry)));
    toast.success('Marked as done');
  };

  return (
    <Banner
      tone="info" size="md" title="You are needed on this tab" className="mx-auto mb-3 w-full max-w-5xl"
      actions={(
        <button
          type="button"
          onClick={finish}
          disabled={saving}
          className={`port-btn ${controlling ? 'port-btn-primary' : 'port-btn-secondary'}`}
        >
          {saving ? 'Saving…' : 'Done'}
        </button>
      )}
    >
      <p className="text-port-text">{request.reason}</p>
    </Banner>
  );
}
