// Bone rotation, mirroring, and browser-local pose presets for the GLB viewer.
import { useId, useState } from 'react';
import { Euler, MathUtils, Quaternion } from 'three';
import { safeReadJsonStorage, safeReadStorage, safeWriteStorage } from '../../lib/safeStorage.js';
import { Undo2 } from '../icons';
import InlineConfirmRow from '../ui/InlineConfirmRow';
import { HUMANOID_POSE_JOINTS, resetGlbJoint } from './glbHumanoidPose.js';

const MAX_PRESETS = 40;
const MAX_NAME = 60;
const storageKeyFor = (modelKey) => `portos.glbPose.presets.v1:${modelKey}`;

const jointLabel = (joint) => joint.replace(/[A-Z]/g, (letter) => ` ${letter.toLowerCase()}`).replace(/^./, (letter) => letter.toUpperCase());
const axes = ['x', 'y', 'z'];

function readPresets(storageKey) {
  const entries = safeReadJsonStorage(storageKey);
  if (!Array.isArray(entries)) return [];
  return entries.flatMap((entry) => {
    if (typeof entry?.name !== 'string' || !entry.name.trim() || !entry.rotations || typeof entry.rotations !== 'object') return [];
    const rotations = {};
    for (const joint of HUMANOID_POSE_JOINTS) {
      const rotation = entry.rotations[joint];
      if (!Array.isArray(rotation) || rotation.length !== 4 || !rotation.every(Number.isFinite)) continue;
      const quaternion = new Quaternion().fromArray(rotation);
      if (quaternion.lengthSq() > 0 && Number.isFinite(quaternion.lengthSq())) rotations[joint] = quaternion.normalize().toArray();
    }
    return [{ name: entry.name.trim().slice(0, MAX_NAME), rotations }];
  }).slice(0, MAX_PRESETS);
}

export default function GlbPosePanel({ modelKey, draft, onSelect, onEdit, onMirror, onReplace, canUndo = false, onUndo }) {
  const controlId = useId();
  const storageKey = storageKeyFor(modelKey);
  const [saved, setSaved] = useState(() => readPresets(storageKey));
  const [name, setName] = useState('');
  const [storageError, setStorageError] = useState(null);
  const [pendingConfirm, setPendingConfirm] = useState(null);
  const { joint, rotations, mirror } = draft;
  const rotation = new Quaternion().fromArray(rotations[joint] ?? resetGlbJoint());
  const angles = new Euler().setFromQuaternion(rotation);
  const trimmedName = name.trim();
  const canSave = Boolean(trimmedName) && (saved.length < MAX_PRESETS || saved.some((entry) => entry.name === trimmedName));

  const write = (next) => {
    const serialized = JSON.stringify(next);
    safeWriteStorage(storageKey, serialized);
    if (safeReadStorage(storageKey) !== serialized) {
      setStorageError('This browser could not save your pose presets.');
      return false;
    }
    setStorageError(null);
    setSaved(next);
    return true;
  };

  const commitSave = (targetName) => {
    const rest = readPresets(storageKey).filter((entry) => entry.name !== targetName);
    if (rest.length >= MAX_PRESETS) {
      setSaved(rest);
      setStorageError('Delete a saved pose before adding another.');
      return;
    }
    if (write([{ name: targetName, rotations }, ...rest])) setName('');
  };

  const save = () => {
    if (!canSave) return;
    const existing = readPresets(storageKey);
    if (existing.some((entry) => entry.name === trimmedName)) {
      setPendingConfirm({ type: 'overwrite', name: trimmedName });
      return;
    }
    setPendingConfirm(null);
    commitSave(trimmedName);
  };

  return (
    <section aria-label="Pose controls" className="space-y-3 border-t border-port-border bg-port-card px-3 py-3 text-sm @2xl:border-t-0">
      <p className="text-xs text-port-text-muted">Select a joint to rotate it. Drag the blue hand and foot handles to bend a limb.</p>
      <div className="flex flex-wrap items-center gap-2">
        <label htmlFor={`${controlId}-joint`}>Joint</label>
        <select
          id={`${controlId}-joint`}
          value={joint}
          onChange={(event) => onSelect(event.target.value)}
          className="min-w-0 rounded border border-port-border bg-port-bg px-2 py-1"
        >
          {HUMANOID_POSE_JOINTS.map((id) => <option key={id} value={id}>{jointLabel(id)}</option>)}
        </select>
        <label className="flex items-center gap-1.5">
          <input type="checkbox" checked={mirror} onChange={(event) => onMirror(event.target.checked)} className="accent-port-accent" />
          Mirror left and right
        </label>
      </div>
      <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,12rem),1fr))] gap-2">
        {axes.map((axis) => {
          const limit = axis === 'y' ? 90 : 180;
          const degrees = Math.round(MathUtils.radToDeg(angles[axis]));
          const id = `${controlId}-${axis}`;
          return (
            <div key={axis} className="flex min-w-0 items-center gap-2">
              <label htmlFor={id}>Rotate {axis.toUpperCase()}</label>
              <input
                id={id}
                type="range"
                min={-limit}
                max={limit}
                value={degrees}
                aria-valuetext={`${degrees} degrees`}
                onChange={(event) => {
                  const next = angles.clone();
                  next[axis] = MathUtils.degToRad(Number(event.target.value));
                  onEdit({ [joint]: new Quaternion().setFromEuler(next).toArray() });
                }}
                className="min-w-0 flex-1 accent-port-accent"
              />
              <span aria-hidden="true" className="min-w-[3em] text-right tabular-nums">{degrees}°</span>
            </div>
          );
        })}
      </div>
      <div className="flex flex-wrap gap-2">
        <button type="button" className="port-btn port-btn-secondary gap-1.5" disabled={!canUndo} onClick={onUndo}>
          <Undo2 className="h-3.5 w-3.5" aria-hidden="true" /> Undo
        </button>
        <button type="button" className="port-btn port-btn-secondary" onClick={() => onEdit({ [joint]: resetGlbJoint() })}>Reset joint</button>
        <button type="button" className="port-btn port-btn-secondary" onClick={() => onReplace({})}>Reset pose</button>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <label htmlFor={`${controlId}-name`}>Pose name</label>
        <input
          id={`${controlId}-name`}
          className="w-40 max-w-full rounded border border-port-border bg-port-bg px-2 py-1"
          value={name}
          maxLength={MAX_NAME}
          onChange={(event) => {
            setName(event.target.value);
            if (pendingConfirm?.type === 'overwrite') setPendingConfirm(null);
          }}
          onKeyDown={(event) => {
            if (event.key !== 'Enter') return;
            event.preventDefault();
            if (!event.repeat) save();
          }}
        />
        <button type="button" className="port-btn port-btn-secondary" disabled={!canSave} onClick={save}>Save pose</button>
      </div>
      {pendingConfirm?.type === 'overwrite' && (
        <InlineConfirmRow
          question={`Overwrite saved pose "${pendingConfirm.name}"?`}
          confirmText="Overwrite"
          dismissOnEscape
          onConfirm={() => {
            commitSave(pendingConfirm.name);
            setPendingConfirm(null);
          }}
          onCancel={() => setPendingConfirm(null)}
        />
      )}
      {saved.length === MAX_PRESETS && <p className="text-xs text-port-text-muted">Delete a saved pose before adding another.</p>}
      {storageError && <p role="alert" className="text-xs text-port-error">{storageError}</p>}
      {saved.length > 0 && (
        <ul className="divide-y divide-port-border" aria-label="Saved poses">
          {saved.map((entry) => (
            <li key={entry.name} className="flex flex-wrap items-center gap-2 py-1">
              <span className="min-w-0 flex-1 break-words">{entry.name}</span>
              <button type="button" className="port-btn port-btn-secondary" aria-label={`Load pose ${entry.name}`} onClick={() => onReplace(entry.rotations)}>Load</button>
              <button
                type="button"
                className="port-btn port-btn-danger"
                aria-label={`Delete pose ${entry.name}`}
                onClick={() => setPendingConfirm({ type: 'delete', name: entry.name })}
              >Delete</button>
            </li>
          ))}
        </ul>
      )}
      {pendingConfirm?.type === 'delete' && (
        <InlineConfirmRow
          question={`Delete saved pose "${pendingConfirm.name}"?`}
          confirmText="Delete"
          dismissOnEscape
          onConfirm={() => {
            write(readPresets(storageKey).filter((preset) => preset.name !== pendingConfirm.name));
            setPendingConfirm(null);
          }}
          onCancel={() => setPendingConfirm(null)}
        />
      )}
    </section>
  );
}
