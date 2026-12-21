// Shared inputs for Film camera setup fields (#25113): a text box saved on blur, and a picker per vocabulary or catalog move.

import { useState } from 'react';
import useCommitOnUnmount from '../../../hooks/useCommitOnUnmount.js';
import { FILM_CAMERA_MOVES_BY_FAMILY, FILM_CAMERA_VIEWPOINT_MAX } from '../../../../../server/lib/film/camera/filmCameraSetups.js';

export const CAMERA_INPUT = 'min-h-7 min-w-0 rounded border border-port-border bg-port-bg px-1.5 text-xs pointer-coarse:min-h-11';

/** A text box that saves on blur (and on unmount) only when its text changed. */
export function BlurText({ id, value = '', onCommit, maxLength = FILM_CAMERA_VIEWPOINT_MAX, placeholder, disabled, className = '' }) {
  const [typed, setTyped] = useState(null);
  const commit = useCommitOnUnmount(disabled ? null : typed, value, onCommit);
  return (
    <input id={id} type="text" value={typed ?? value} maxLength={maxLength} placeholder={placeholder} disabled={disabled}
      className={`${CAMERA_INPUT} ${className}`}
      onChange={(event) => setTyped(event.target.value)}
      onBlur={() => { if (typed != null) commit(typed.trim()); setTyped(null); }} />
  );
}

/**
 * One camera field's input. `value` is the field's own value (undefined when unset) and `emptyLabel` names
 * what the empty choice means here ("None" in a setup, "From setup: Knee height" on a shot).
 */
export function CameraFieldInput({ id, field, value, emptyLabel, onChange, disabled }) {
  if (field.kind === 'text') {
    return <BlurText id={id} value={value ?? ''} placeholder={emptyLabel} disabled={disabled} className="w-full" onCommit={(next) => onChange(next || undefined)} />;
  }
  if (field.kind === 'motion') {
    return (
      <select id={id} className={CAMERA_INPUT} value={value?.move ?? ''} disabled={disabled}
        onChange={(event) => onChange(event.target.value ? { ...value, move: event.target.value } : undefined)}>
        <option value="">{emptyLabel}</option>
        {FILM_CAMERA_MOVES_BY_FAMILY.map(([family, moves]) => (
          <optgroup key={family} label={family}>
            {moves.map((move) => <option key={move.value} value={move.value}>{move.label}</option>)}
          </optgroup>
        ))}
      </select>
    );
  }
  return (
    <select id={id} className={CAMERA_INPUT} value={value ?? ''} disabled={disabled} onChange={(event) => onChange(event.target.value || undefined)}>
      <option value="">{emptyLabel}</option>
      {field.options.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
    </select>
  );
}
