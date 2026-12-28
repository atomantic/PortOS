/** Switch the on-air channel's video renderer without changing the conversation or voice transport. */
import { useState } from 'react';
import { getVoiceRigModelUrl } from '../../../../server/lib/voice/riggedAvatar.js';
import useMounted from '../../hooks/useMounted';
import usePrefersReducedMotion from '../../hooks/usePrefersReducedMotion';
import { Link } from '../../lib/router/index.js';
import { isWebGLAvailable } from '../../lib/webglSupport';
import { patchAvatarChannel } from '../../services/apiVoiceAvatar';
import { editorPath } from './ChannelHumanoidPicker';
import ChannelRendererSelector from './ChannelRendererSelector';
import { describeRigValidationError } from './riggedAvatarAuthoring';
import VoiceLipSyncDriverSelector from './VoiceLipSyncDriverSelector.jsx';

const link = 'inline-flex min-h-6 items-center text-xs text-port-accent-text underline underline-offset-2 pointer-coarse:min-h-11';

export default function VideoFeedPicker({ library, channel, onManage, onOpenAppearance }) {
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState('');
  const mounted = useMounted();
  const reduced = usePrefersReducedMotion();
  const { error, updateData, refetch } = library;
  if (error || !channel) {
    return error ? (
      <div role="alert" className="flex flex-wrap items-center gap-2 text-xs text-port-error-text">
        Could not load the current channel.
        <button type="button" className="port-btn port-btn-secondary text-xs" onClick={refetch}>Retry channels</button>
      </div>
    ) : <p role="status" className="text-xs text-port-text-muted">Loading channel…</p>;
  }

  const { index, rig, renderer = 'auto' } = channel;
  const number = index + 1;
  const available = Boolean(getVoiceRigModelUrl(rig));
  const modelName = rig?.humanoidName || 'Assigned 3D avatar';
  const save = async change => {
    setFailure('');
    setSaving(true);
    try {
      const next = await patchAvatarChannel(index, change, { silent: true });
      // A different channel or portrait may be on air by the time validation
      // completes. Never restore the old selection from a late response.
      if (mounted.current) updateData(next);
      else void refetch();
    } finally {
      if (mounted.current) setSaving(false);
    }
  };

  const select = async id => {
    setFailure('');
    if (id === 'rigged' && !available) {
      onOpenAppearance?.(index, { needsRigPrompt: true });
      return;
    }
    if (id === renderer) return;
    try {
      await save({ renderer: id });
    } catch (err) {
      if (!mounted.current) return;
      const reason = id === 'rigged' ? describeRigValidationError(err) : 'Could not change the video feed. Try again.';
      setFailure(reason);
      if (id === 'rigged') onOpenAppearance?.(index, { needsRigPrompt: true, rigError: reason });
    }
  };

  return (
    <section aria-label={`Video feed for channel ${number}`} className="@container min-w-0 space-y-2 rounded-xl border border-port-border bg-port-card p-3 text-port-text">
      <div className="flex items-center justify-between gap-2">
        <h2 className="min-w-0 truncate font-mono text-xs font-semibold uppercase tracking-wider">
          CH{number}{channel.label && ` · ${channel.label}`}
        </h2>
        <button type="button" className={`${link} shrink-0`} onClick={onManage}>Manage channels</button>
      </div>
      <ChannelRendererSelector
        value={renderer}
        ariaLabel="Video source"
        disabled={saving}
        onChange={select}
      />
      {saving && <p role="status" className="text-xs text-port-text-muted">Updating CH{number}…</p>}
      {failure && <p role="alert" className="text-xs text-port-error-text">{failure}</p>}
      {renderer === 'rigged' ? (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="min-w-0 flex-1 basis-48 text-xs">
            <p className="truncate font-semibold">{available ? modelName : '3D model unavailable'}</p>
            <p className="mt-1 text-port-text-muted">{!available ? 'Choose a compatible model to animate this channel.'
              : reduced ? 'Reduced motion is on. The portrait stays still on this device.'
              : !isWebGLAvailable() ? 'This browser needs WebGL to show the 3D model. Using the still portrait.'
              : 'Lip sync follows the agent’s audio in standard and realtime calls.'}</p>
          </div>
          <div className="flex items-center gap-3">
            {available && rig.humanoidAvatarId && <Link className={link} to={editorPath(number, rig.humanoidAvatarId)}>Edit model</Link>}
            <button type="button" className="port-btn port-btn-secondary min-h-11 text-xs" disabled={saving}
              onClick={() => onOpenAppearance?.(index, { needsRigPrompt: !available })}>{available ? 'Change model' : 'Choose model'}</button>
          </div>
        </div>
      ) : renderer === 'still' && <p className="text-xs text-port-text-muted">The channel portrait stays still during calls.</p>}
      {renderer === 'rigged' && available && <VoiceLipSyncDriverSelector value={channel.lipSyncDriver} disabled={saving}
        onChange={lipSyncDriver => save({ lipSyncDriver }).catch(() => setFailure('Could not change the lip-sync driver. Try again.'))} />}
    </section>
  );
}
