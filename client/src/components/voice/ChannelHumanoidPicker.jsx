/** Pick or preview a saved 3D character inside the Channel Appearance drawer without changing the channel's agent or fallback portrait. */
import { useState } from 'react';
import { isHumanoidVoiceReady, isRigCamera } from '../../../../server/lib/voice/riggedAvatar.js';
import useMounted from '../../hooks/useMounted';
import { Link } from '../../lib/router/index.js';
import { describeRigValidationError } from './riggedAvatarAuthoring';

export const editorPath = (number, id) => `/3d/avatars${id ? `/${encodeURIComponent(id)}` : ''}?channel=${number}`;
const linkClass = 'inline-flex min-h-6 items-center text-xs text-port-accent-text underline underline-offset-2 pointer-coarse:min-h-11';
const backendNames = new Map([['metahuman', 'MetaHuman'], ['mhr', 'Meta MHR'], ['mpfb2', 'MakeHuman'], ['procedural', 'Procedural']]);

export function SavedHumanoids({ channel, number, choices, onSelectRig, onApplied, onClose, showEditorLink = false }) {
  const { data, loading, error, refetch } = choices || {};
  const [id, setId] = useState(channel.rig?.humanoidAvatarId ?? '');
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState('');
  const mounted = useMounted();
  const { rig } = channel;
  const assigned = !rig?.unavailable && rig?.humanoidAvatarId;
  const selected = data?.find((item) => item.id === id);
  const same = Boolean(selected && rig?.humanoidAvatarId === selected.id);
  const applied = same && channel.renderer === 'rigged' && !rig.unavailable;
  const canApply = !saving && !applied && isHumanoidVoiceReady(selected?.build);

  const apply = async () => {
    if (!canApply) return;
    setSaving(true);
    setFailure('');
    try {
      await onSelectRig({
        humanoidAvatarId: selected.id,
        ...(same && isRigCamera(rig.camera) && { camera: rig.camera }),
      });
      if (mounted.current) {
        setSaving(false);
        onApplied?.();
        onClose?.();
      }
    } catch (err) {
      if (mounted.current) {
        setFailure(describeRigValidationError(err));
        setSaving(false);
      }
    }
  };

  return (
    <div className="space-y-3">
      {error ? (
        <div className="flex flex-wrap items-center gap-2">
          <p role="alert" className="text-xs text-port-error-text">Could not load saved humanoids.</p>
          <button type="button" className="port-btn port-btn-secondary text-xs" onClick={refetch}>Retry</button>
        </div>
      ) : loading || !data ? (
        <p role="status" className="text-xs text-port-text-muted">Loading saved humanoids…</p>
      ) : !data.length ? (
        <p role="status" className="text-xs text-port-text-muted">
          No saved humanoids yet. Create one or import a MetaHuman in the editor.
        </p>
      ) : (
        <div className="space-y-2.5">
          <div className="flex flex-wrap items-center gap-2 sm:flex-nowrap">
            <select
              aria-label={`Humanoid for channel ${number}`}
              value={selected?.id ?? ''}
              disabled={saving}
              onChange={(event) => { setId(event.target.value); setFailure(''); }}
              className="min-h-11 min-w-0 flex-1 rounded-lg border border-port-border bg-port-bg px-2.5 text-xs text-port-text"
            >
              <option value="">Choose a humanoid</option>
              {data.map(({ id: itemId, spec, build }) => (
                <option key={itemId} value={itemId} disabled={!isHumanoidVoiceReady(build)}>
                  {spec.name} · {backendNames.get(build.backend) || build.backend}{!isHumanoidVoiceReady(build) && ' · Needs lip sync'}
                </option>
              ))}
            </select>
            <button
              type="button"
              className="port-btn port-btn-tint min-h-11 shrink-0 text-xs"
              onClick={apply}
              disabled={!canApply}
            >
              {saving ? 'Checking model…' : applied ? `In use on CH${number}` : `Use on CH${number}`}
            </button>
          </div>
          {failure && <p role="alert" className="text-xs text-port-error-text">{failure}</p>}
          {!data.some((item) => isHumanoidVoiceReady(item.build)) && (
            <p className="text-xs text-port-warning">
              These models need speech controls. Import a face with mouth shapes or generate a new character.
            </p>
          )}
        </div>
      )}

      {(showEditorLink || (selected && !same)) && (
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
          {selected && !same && (
            <Link className={linkClass} to={editorPath(number, selected.id)} aria-label={`Preview ${selected.spec.name} in editor`}>
              Preview in editor
            </Link>
          )}
          {showEditorLink && (
            <Link
              className={linkClass}
              to={editorPath(number, assigned)}
              aria-label={`${assigned ? 'Edit' : 'Create or import'} humanoid for channel ${number}`}
            >
              {assigned ? 'Edit humanoid' : 'Create or import'}
            </Link>
          )}
        </div>
      )}
    </div>
  );
}

export default function ChannelHumanoidPicker(props) {
  return <SavedHumanoids {...props} showEditorLink />;
}
