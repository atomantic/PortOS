/** Assign an existing GLB to a chosen Voice Call channel with its current still fallback. */
import { useState } from 'react';
import { patchAvatarChannel } from '../../services/apiVoiceAvatar.js';
import { isRigCamera } from '../../../../server/lib/voice/riggedAvatar.js';
import toast from '../ui/Toast';
import { useAvatarLibrary } from './useAvatarLibrary';

export default function UseInVoiceCall({ source, camera, disabled = false }) {
  const { data, loading, error, updateData, refetch } = useAvatarLibrary();
  const [selectedIndex, setSelectedIndex] = useState(null);
  const [saving, setSaving] = useState(false);
  const index = selectedIndex ?? data?.active;
  const channel = data?.channels[index];

  const assign = async () => {
    if (!channel || saving || disabled) return;
    setSaving(true);
    try {
      const rig = {
        ...source,
        sourceAvatar: channel.avatar ?? null,
        ...(isRigCamera(camera) && { camera }),
      };
      const library = await patchAvatarChannel(index, { renderer: 'rigged', rig }, { silent: true });
      updateData(library);
      toast.success(`Voice Call channel ${index + 1} now uses this 3D avatar`);
    } catch (error) {
      toast.error(error.message || 'Could not assign this model to Voice Call');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="flex flex-wrap items-center gap-2">
      {data ? (
        <>
          <label className="flex min-w-0 items-center gap-2 text-xs text-port-text-muted">
            Voice channel
            <select className="min-h-9 min-w-0 max-w-48 rounded border border-port-border bg-port-bg px-2 text-port-text"
              value={index} disabled={saving || disabled} onChange={(event) => setSelectedIndex(Number(event.target.value))}>
              {data.channels.map((entry, i) => (
                <option key={i} value={i}>{`CH${i + 1}${entry.label ? ` · ${entry.label}` : ''}`}</option>
              ))}
            </select>
          </label>
          <button type="button" className="port-btn port-btn-secondary text-xs"
            onClick={assign} disabled={!channel || saving || disabled}>
            {saving ? 'Assigning…' : 'Use in Voice Call'}
          </button>
        </>
      ) : error ? (
        <>
          <span role="status" className="text-xs text-port-text-muted">Could not load voice channels.</span>
          <button type="button" className="port-btn port-btn-secondary text-xs" onClick={refetch}>Retry</button>
        </>
      ) : loading && <span role="status" className="text-xs text-port-text-muted">Loading voice channels…</span>}
    </div>
  );
}
