/** Assign an existing GLB to a chosen Voice Call channel with its current still fallback. */
import { useState } from 'react';
import { patchAvatarChannel, saveAvatarChannels } from '../../services/apiVoiceAvatar.js';
import { isRigCamera, sameRigCamera } from '../../../../server/lib/voice/riggedAvatar.js';
import { Link } from '../../lib/router/index.js';
import toast from '../ui/Toast';
import { channelVoiceLabel, useAvatarLibrary } from './useAvatarLibrary';

export default function UseInVoiceCall({ source, camera, disabled = false, index: controlledIndex, onSelectChannel, onAssigned }) {
  const { data, loading, error, updateData, refetch } = useAvatarLibrary();
  const [selectedIndex, setSelectedIndex] = useState(null);
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState('');
  const index = controlledIndex ?? selectedIndex ?? data?.active;
  const channel = data?.channels[index];
  const editor = Boolean(onSelectChannel);
  const assigned = channel?.renderer === 'rigged' && !channel.rig?.unavailable && channel.rig
    && (source.humanoidAvatarId ? channel.rig.humanoidAvatarId === source.humanoidAvatarId : channel.rig.mediaKey === source.mediaKey);
  const applied = assigned && sameRigCamera(channel.rig.camera, camera);
  const onAir = data?.active === index;

  const assign = async () => {
    if (!channel || saving || disabled) return;
    setSaving(true);
    setFailure('');
    try {
      const rig = {
        ...source,
        sourceAvatar: channel.avatar ?? null,
        ...(isRigCamera(camera) && { camera }),
      };
      const library = await patchAvatarChannel(index, { renderer: 'rigged', rig }, { silent: true });
      updateData(library);
      onAssigned?.();
      toast.success(`Voice Call channel ${index + 1} now uses this 3D avatar`);
    } catch (err) {
      setFailure(err.message || 'Could not assign this model to Voice Call');
    } finally {
      setSaving(false);
    }
  };

  const activate = async () => {
    setSaving(true);
    setFailure('');
    try {
      updateData(await saveAvatarChannels({ active: index }, { silent: true }));
    } catch (err) {
      setFailure(err.message || 'Could not change the active channel');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="flex min-w-0 flex-wrap items-center gap-2">
      {data ? (
        <>
          <label className="flex min-w-0 flex-wrap items-center gap-2 text-xs text-port-text-muted">
            Voice channel
            <select aria-label="Voice channel" className="min-h-9 min-w-0 max-w-48 rounded border border-port-border bg-port-bg px-2 text-port-text"
              value={index} disabled={saving || disabled} onChange={event => {
                setFailure('');
                (onSelectChannel ?? setSelectedIndex)(Number(event.target.value));
              }}>
              {data.channels.map((entry, i) => (
                <option key={i} value={i}>{`CH${i + 1}${entry.label ? ` · ${entry.label}` : ''}${i === data.active ? ' · On air' : ''}`}</option>
              ))}
            </select>
          </label>
          {!applied ? (
            <button type="button" className="port-btn port-btn-tint text-xs" onClick={assign} disabled={!channel || saving || disabled}>
              {saving ? 'Assigning…' : assigned ? 'Save framing' : 'Use in Voice Call'}
            </button>
          ) : (
            <span role="status" className="text-xs text-port-success">Assigned to CH{index + 1}</span>
          )}
          {editor && applied && (onAir ? (
            <Link to="/voice/call" className="text-sm text-port-accent-text underline">Open Voice Call</Link>
          ) : (
            <button type="button" className="port-btn port-btn-secondary text-xs" disabled={saving || disabled} onClick={activate}>
              Put CH{index + 1} on air
            </button>
          ))}
          {editor && channel && (
            <div className="flex w-full flex-wrap gap-x-2 text-xs text-port-text-muted">
              <span className="min-w-0 break-words">{channel.agent?.name || 'Default agent'} · {channelVoiceLabel(channel, 'Default voice')}</span>
              <Link to={`/voice/call?tune=${index + 1}`} className="text-port-accent-text underline">Tune agent</Link>
            </div>
          )}
          {failure && <p role="alert" className="w-full break-words text-xs text-port-error-text">{failure}</p>}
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
