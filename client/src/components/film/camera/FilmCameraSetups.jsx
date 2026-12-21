// The Film draft's named camera setups (#25113): add the starter examples, edit, pick the default and remove, showing the affected shots first.

import { useState } from 'react';
import { CAMERA_FRAMINGS, CAMERA_SPEEDS } from '../../../../../server/lib/cameraMovements.js';
import { FILM_CAMERA_FIELDS, FILM_CAMERA_NAME_MAX, FILM_CAMERA_SETUP_LIMIT, FILM_CAMERA_STARTERS } from '../../../../../server/lib/film/camera/filmCameraSetups.js';
import { shotsUsingCameraSetup } from '../../../../../server/lib/film/camera/filmCameraCuts.js';
import { addCameraStarters, newCameraSetupId, removeCameraSetup, saveCameraSetup, setDefaultCameraSetup } from '../../../../../server/lib/film/camera/filmCameraEdits.js';
import { CAMERA_INPUT, CameraFieldInput } from './FilmCameraFields.jsx';

const shotList = (ids) => (ids.length ? ids.join(', ') : 'none');
// "shot a" / "shots a, c": the affected shots by ID.
const shotsNamed = (ids) => `${ids.length === 1 ? 'shot' : 'shots'} ${shotList(ids)}`;

function SetupEditor({ setup, affected, onSave, onCancel }) {
  const [draft, setDraft] = useState(setup);
  const set = (key, value) => setDraft((current) => {
    const { [key]: _old, ...rest } = current;
    return value === undefined ? rest : { ...rest, [key]: value };
  });
  const setMotion = (key, value) => set('motion', { ...draft.motion, [key]: value || undefined });
  const id = (key) => `film-camera-edit-${key}`;
  return (
    <form className="space-y-1.5 rounded border border-port-accent/40 p-2" aria-label={`Edit ${setup.name || 'new setup'}`}
      onSubmit={(event) => { event.preventDefault(); if (draft.name.trim()) onSave({ ...draft, name: draft.name.trim() }); }}>
      <div className="flex flex-wrap items-center gap-1.5">
        <label htmlFor={id('name')} className="text-[11px] text-port-text-muted">Name</label>
        <input id={id('name')} className={`${CAMERA_INPUT} flex-1 basis-32`} value={draft.name} maxLength={FILM_CAMERA_NAME_MAX} required
          onChange={(event) => set('name', event.target.value)} />
      </div>
      {FILM_CAMERA_FIELDS.map((field) => (
        <div key={field.key} className="flex flex-wrap items-center gap-1.5">
          <label htmlFor={id(field.key)} className="w-24 shrink-0 text-[11px] text-port-text-muted">{field.label}</label>
          <div className="min-w-0 flex-1 basis-40">
            <CameraFieldInput id={id(field.key)} field={field} value={draft[field.key]} emptyLabel={field.kind === 'motion' ? 'No move' : 'Not set'}
              onChange={(value) => set(field.key, value)} />
          </div>
          {field.kind === 'motion' && draft.motion && (
            <>
              <label htmlFor={id('speed')} className="text-[11px] text-port-text-muted">Speed</label>
              <select id={id('speed')} className={CAMERA_INPUT} value={draft.motion.speed ?? ''} onChange={(event) => setMotion('speed', event.target.value)}>
                <option value="">Move default</option>
                {CAMERA_SPEEDS.map((speed) => <option key={speed} value={speed}>{speed}</option>)}
              </select>
              <label htmlFor={id('end')} className="text-[11px] text-port-text-muted">Ends on</label>
              <select id={id('end')} className={CAMERA_INPUT} value={draft.motion.endFraming ?? ''} onChange={(event) => setMotion('endFraming', event.target.value)}>
                <option value="">Move default</option>
                {CAMERA_FRAMINGS.map((framing) => <option key={framing} value={framing}>{framing.replace('-', ' ')}</option>)}
              </select>
            </>
          )}
        </div>
      ))}
      <p role="status" className="text-[11px] text-port-text-muted">
        {affected.length ? `Saving changes ${shotsNamed(affected)}.` : 'No shot uses this setup yet.'}
      </p>
      <div className="flex flex-wrap gap-1.5">
        <button type="submit" className="port-studio-btn port-studio-btn-primary" disabled={!draft.name.trim()}>Save setup</button>
        <button type="button" className="port-studio-btn" onClick={onCancel}>Cancel</button>
      </div>
    </form>
  );
}

export default function FilmCameraSetups({ scenes, cameras, shots, disabled, onEdit }) {
  const [editing, setEditing] = useState(null);
  const [removing, setRemoving] = useState(null);
  const setups = cameras?.setups ?? [];
  const defaultId = cameras?.defaultId ?? null;
  const usedBy = (setupId) => shotsUsingCameraSetup(scenes, cameras, shots, setupId);
  const defaultName = setups.find((setup) => setup.id === defaultId)?.name;
  const startNew = () => setEditing({ id: newCameraSetupId('setup', setups), name: '' });
  const explicitUsers = (setupId) => scenes.filter((scene) => shots?.[scene.sceneId]?.camera?.setupId === setupId).map((scene) => scene.sceneId);

  return (
    <section aria-label="Camera setups" className="space-y-2">
      <h3 className="text-xs font-medium text-port-text">Camera setups</h3>
      <p className="text-[11px] text-port-text-muted">
        Where the camera is and how it behaves, written into the shot prompts. Shots follow the default unless one chooses another. The picture style and Film Look stay as they are.
      </p>
      {setups.length > 0 && (
        <fieldset disabled={disabled} className="space-y-1">
          <legend className="sr-only">Default camera setup</legend>
          <label className="flex items-center gap-1.5 text-xs">
            <input type="radio" name="film-camera-default" checked={!defaultId} onChange={() => onEdit((state) => setDefaultCameraSetup(state, null))} />
            No default
          </label>
          <ul className="space-y-1">
            {setups.map((setup) => {
              const users = usedBy(setup.id);
              return (
                <li key={setup.id} className="space-y-1 rounded border border-port-border/80 p-1.5">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <label className="flex min-w-0 flex-1 items-center gap-1.5 text-xs">
                      <input type="radio" name="film-camera-default" checked={defaultId === setup.id}
                        onChange={() => onEdit((state) => setDefaultCameraSetup(state, setup.id))} />
                      <span className="truncate">{setup.name}</span>
                      {defaultId === setup.id && <span className="text-[11px] text-port-accent">Default</span>}
                    </label>
                    <span className="text-[11px] text-port-text-muted">Shots: {shotList(users)}</span>
                    <button type="button" className="port-studio-btn" aria-label={`Edit ${setup.name}`} onClick={() => { setRemoving(null); setEditing(setup); }}>Edit</button>
                    <button type="button" className="port-studio-btn" aria-label={`Remove ${setup.name}`} onClick={() => { setEditing(null); setRemoving(setup.id); }}>Remove</button>
                  </div>
                  {removing === setup.id && (
                    <div role="alert" className="flex flex-wrap items-center gap-1.5 text-[11px]">
                      <span>
                        {explicitUsers(setup.id).length
                          ? `Chosen by ${shotsNamed(explicitUsers(setup.id))}, which will then ${defaultId && defaultId !== setup.id ? `follow the default (${defaultName})` : 'have no camera setup'}.`
                          : `No shot chooses ${setup.name} directly.`}
                        {defaultId === setup.id && ` It is the default, so ${shotsNamed(users)} will have no camera setup.`}
                      </span>
                      <button type="button" className="port-studio-btn port-btn-danger" onClick={() => { onEdit((state) => removeCameraSetup(state, setup.id)); setRemoving(null); }}>Remove setup</button>
                      <button type="button" className="port-studio-btn" onClick={() => setRemoving(null)}>Keep it</button>
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        </fieldset>
      )}
      {editing && (
        <SetupEditor key={editing.id} setup={editing} affected={usedBy(editing.id)}
          onCancel={() => setEditing(null)}
          onSave={(setup) => { onEdit((state) => saveCameraSetup(state, setup)); setEditing(null); }} />
      )}
      <div className="flex flex-wrap gap-1.5">
        <button type="button" className="port-studio-btn" disabled={disabled || setups.length >= FILM_CAMERA_SETUP_LIMIT} onClick={startNew}>New setup</button>
        {FILM_CAMERA_STARTERS.some((starter) => !setups.some((setup) => setup.id === starter.id)) && (
          <button type="button" className="port-studio-btn" disabled={disabled} onClick={() => onEdit((state) => addCameraStarters(state, FILM_CAMERA_STARTERS))}>
            Add example setups
          </button>
        )}
      </div>
    </section>
  );
}
