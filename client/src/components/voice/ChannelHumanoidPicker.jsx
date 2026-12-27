/** Pick or preview a saved 3D character without changing the channel's agent or still portrait. */
import { useState } from 'react';
import { isHumanoidVoiceReady, isRigCamera } from '../../../../server/lib/voice/riggedAvatar.js';
import useMounted from '../../hooks/useMounted';
import { Link } from '../../lib/router/index.js';
import { describeRigValidationError } from './riggedAvatarAuthoring';

export const editorPath = (number, id) => `/3d/avatars${id ? `/${encodeURIComponent(id)}` : ''}?channel=${number}`;
const linkClass = 'inline-flex min-h-6 items-center text-xs text-port-accent-text underline underline-offset-2 pointer-coarse:min-h-11';
const backendNames = new Map([['metahuman', 'MetaHuman'], ['mhr', 'Meta MHR'], ['mpfb2', 'MakeHuman'], ['procedural', 'Procedural']]);

export function SavedHumanoids({ choices, number, channel, onSelectRig, onClose }) {
  const { data, loading, error, refetch } = choices;
  const [id, setId] = useState(channel.rig?.humanoidAvatarId ?? '');
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState('');
  const mounted = useMounted();
  const selected = data?.find(item => item.id === id);
  const same = selected && channel.rig?.humanoidAvatarId === selected.id;
  const applied = same && channel.renderer === 'rigged' && !channel.rig.unavailable;
  const canApply = !saving && !applied && isHumanoidVoiceReady(selected?.build);

  const apply = async () => {
    if (!canApply) return;
    setSaving(true);
    setFailure('');
    try {
      await onSelectRig({
        humanoidAvatarId: selected.id,
        ...(same && isRigCamera(channel.rig.camera) && { camera: channel.rig.camera }),
      });
      if (mounted.current) onClose();
    } catch (err) {
      if (mounted.current) {
        setFailure(describeRigValidationError(err));
        setSaving(false);
      }
    }
  };

  if (error) return (
    <div className="flex flex-wrap items-center gap-2">
      <p role="alert" className="text-xs text-port-error-text">Could not load saved humanoids.</p>
      <button type="button" className="port-btn port-btn-secondary text-xs" onClick={refetch}>Retry</button>
    </div>
  );
  if (loading) return <p role="status" className="text-xs text-port-text-muted">Loading saved humanoids…</p>;
  if (!data.length) return <p role="status" className="text-xs text-port-text-muted">No saved humanoids yet. Create one or import a MetaHuman in the editor.</p>;

  return (
    <div className="space-y-2 rounded-lg border border-port-border bg-port-card p-2">
      <select aria-label={`Humanoid for channel ${number}`} value={selected?.id ?? ''} disabled={saving}
        onChange={event => { setId(event.target.value); setFailure(''); }}
        className="min-h-11 w-full min-w-0 rounded-lg border border-port-border bg-port-bg px-2 text-sm text-port-text">
        <option value="">Choose a humanoid</option>
        {data.map(({ id, spec, build }) => (
          <option key={id} value={id} disabled={!isHumanoidVoiceReady(build)}>
            {spec.name} · {backendNames.get(build.backend) || build.backend}{!isHumanoidVoiceReady(build) && ' · Needs lip sync'}
          </option>
        ))}
      </select>
      <div className="flex flex-wrap items-center gap-3">
        <button type="button" className="port-btn port-btn-tint min-h-11 text-xs" onClick={apply} disabled={!canApply}>
          {saving ? 'Checking model…' : applied ? `In use on CH${number}` : `Use on CH${number}`}
        </button>
        {selected && !same && (
          <Link className={linkClass} to={editorPath(number, id)} aria-label={`Preview ${selected.spec.name} in editor`}>Preview in editor</Link>
        )}
      </div>
      {failure && <p role="alert" className="text-xs text-port-error-text">{failure}</p>}
      {data.some(item => isHumanoidVoiceReady(item.build))
        ? <p className="text-xs text-port-text-muted">The channel keeps its agent, voice and fallback portrait.</p>
        : <p className="text-xs text-port-warning">These models need speech controls. Import a face with mouth shapes or generate a new character.</p>}
    </div>
  );
}

export default function ChannelHumanoidPicker({ channel, number, choices, onRenderer, onSelectRig, onToggle }) {
  const { rig } = channel;
  const assigned = !rig?.unavailable && rig?.humanoidAvatarId;
  return (
    <>
      <div className="flex flex-wrap items-end gap-2">
        <div className="min-w-0 grow basis-60">
          <div className="flex flex-wrap items-baseline justify-between gap-x-2 text-xs text-port-text-muted">
            <label htmlFor={`channel-renderer-${number}`}>Avatar renderer</label>
            {rig && (
              <span className={`truncate ${rig.unavailable ? 'text-port-warning' : 'text-port-text'}`}
                title={rig.humanoidName || rig.humanoidAvatarId || rig.mediaKey}>
                {rig.unavailable ? '3D avatar unavailable' : assigned ? rig.humanoidName || 'Humanoid 3D avatar ready' : '3D avatar ready'}
              </span>
            )}
          </div>
          <select id={`channel-renderer-${number}`} aria-label={`Channel ${number} avatar renderer`}
            value={channel.renderer || 'auto'} onChange={event => onRenderer(event.target.value)}
            className="mt-1 min-h-11 w-full rounded-lg border border-port-border bg-port-card px-2 text-xs text-port-text">
            <option value="auto">Automatic (AvatarForcing)</option>
            <option value="still">Still portrait</option>
            <option value="rigged" disabled={!rig || rig.unavailable}>3D avatar · experimental</option>
          </select>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button type="button" className="port-btn port-btn-secondary min-h-11 px-2 text-xs" aria-expanded={Boolean(choices)}
            aria-label={`Saved humanoids for channel ${number}`} onClick={onToggle}>
            Saved humanoids
          </button>
          <Link className={linkClass} to={editorPath(number, assigned)}
            aria-label={`${assigned ? 'Edit' : 'Create or import'} humanoid for channel ${number}`}>
            {assigned ? 'Edit humanoid' : 'Create or import'}
          </Link>
        </div>
      </div>
      {choices && <SavedHumanoids choices={choices} number={number} channel={channel} onSelectRig={onSelectRig} onClose={onToggle} />}
    </>
  );
}
