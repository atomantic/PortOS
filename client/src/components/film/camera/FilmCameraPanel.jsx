// Film Editor's Camera panel (#25113): the open shot's setup against the shots either side of its cuts, and the draft's camera setups.

import { useMemo, useState } from 'react';
import { cameraFieldLabel, FILM_CAMERA_REASON_MAX } from '../../../../../server/lib/film/camera/filmCameraSetups.js';
import { cameraFieldRows, filmCameraRows } from '../../../../../server/lib/film/camera/filmCameraCuts.js';
import { assignCameraSetup, setShotCameraField, setShotCameraReason } from '../../../../../server/lib/film/camera/filmCameraEdits.js';
import { BlurText, CAMERA_INPUT, CameraFieldInput } from './FilmCameraFields.jsx';
import FilmCameraSetups from './FilmCameraSetups.jsx';
import FilmSaveError from '../FilmSaveError.jsx';

const SOURCE_TEXT = { shot: 'Set on this shot', setup: 'From the chosen setup', default: 'From the default' };

const setupName = (row) => (row?.camera.missing ? 'Missing setup' : row?.camera.setup?.name ?? 'No setup');

function Neighbor({ row, label, value, changed }) {
  if (!row) return <span className="text-[11px] text-port-text-subtle">{label}: —</span>;
  return (
    <span className={`rounded px-1 text-[11px] ${changed ? 'bg-port-warning/15 text-port-text' : 'text-port-text-muted'}`}>
      {label} ({row.sceneId}): {value || '—'}{changed && <span className="sr-only"> (changes at this cut)</span>}
    </span>
  );
}

function ShotCamera({ rows, index, cameras, disabled, onEdit }) {
  const row = rows[index];
  const previous = rows[index - 1] ?? null;
  const next = rows[index + 1] ?? null;
  const { camera, sceneId } = row;
  const setups = cameras?.setups ?? [];
  const defaultName = setups.find((setup) => setup.id === cameras?.defaultId)?.name;
  const [rangeEnd, setRangeEnd] = useState(sceneId);
  const range = rows.slice(index, Math.max(index, rows.findIndex((item) => item.sceneId === rangeEnd)) + 1).map((item) => item.sceneId);
  const nextChanged = next ? new Set(next.changed) : new Set();
  const fieldRows = cameraFieldRows(camera);
  const neighborFields = (other) => Object.fromEntries(cameraFieldRows(other?.camera).map((field) => [field.key, field.value]));
  const before = neighborFields(previous);
  const after = neighborFields(next);
  const explicitSetup = camera.explicit ? camera.setupId : '';

  return (
    <section aria-label={`Camera for shot ${sceneId}`} className="space-y-2 rounded border border-port-border/80 bg-port-bg/40 p-2">
      <h3 className="text-xs font-medium text-port-text">Shot {sceneId}: {setupName(row)}</h3>
      {row.status === 'missing' && (
        <p role="alert" className="text-[11px] text-port-error">This shot names a camera setup that no longer exists. Choose a setup or reset it to inherited.</p>
      )}
      {row.status === 'unassigned' && (
        <p role="status" className="text-[11px] text-port-warning">No camera setup: choose one here or set a default below.</p>
      )}
      <fieldset disabled={disabled} className="space-y-1.5">
        <legend className="sr-only">Setup for this shot</legend>
        <div className="flex flex-wrap items-center gap-1.5">
          <label htmlFor="film-camera-setup" className="text-[11px] text-port-text-muted">Setup</label>
          <select id="film-camera-setup" className={`${CAMERA_INPUT} flex-1 basis-40`} value={explicitSetup}
            onChange={(event) => onEdit((state) => assignCameraSetup(state, [sceneId], event.target.value || null))}>
            <option value="">{defaultName ? `Follow the default (${defaultName})` : 'Follow the default (none set)'}</option>
            {camera.missing && camera.explicit && <option value={camera.setupId} disabled>Missing setup</option>}
            {setups.map((setup) => <option key={setup.id} value={setup.id}>{setup.name}</option>)}
          </select>
          <span className="text-[11px] text-port-text-muted">{camera.explicit ? 'Chosen for this shot' : 'Inherited'}</span>
          <button type="button" className="port-studio-btn" disabled={!camera.explicit && !camera.reason && !Object.values(camera.sources).includes('shot')}
            onClick={() => onEdit((state) => assignCameraSetup(state, [sceneId], null))}>
            Reset to inherited
          </button>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <label htmlFor="film-camera-reason" className="text-[11px] text-port-text-muted">Why the view changes</label>
          <BlurText id="film-camera-reason" value={camera.reason} maxLength={FILM_CAMERA_REASON_MAX} className="flex-1 basis-40"
            placeholder="e.g. show where the rider lands" onCommit={(reason) => onEdit((state) => setShotCameraReason(state, sceneId, reason))} />
        </div>
        {rows.length > index + 1 && (
          <div className="flex flex-wrap items-center gap-1.5">
            <label htmlFor="film-camera-range" className="text-[11px] text-port-text-muted">Through shot</label>
            <select id="film-camera-range" className={CAMERA_INPUT} value={rangeEnd} onChange={(event) => setRangeEnd(event.target.value)}>
              {rows.slice(index).map((item) => <option key={item.sceneId} value={item.sceneId}>{item.sceneId}</option>)}
            </select>
            <button type="button" className="port-studio-btn" disabled={!camera.setup || range.length < 2}
              onClick={() => onEdit((state) => assignCameraSetup(state, range, camera.setupId))}>
              Use {camera.setup?.name ?? 'this setup'} for {range.length} shots
            </button>
            <button type="button" className="port-studio-btn" disabled={range.length < 2}
              onClick={() => onEdit((state) => assignCameraSetup(state, range, null))}>
              Reset {range.length} shots
            </button>
          </div>
        )}
      </fieldset>

      <fieldset disabled={disabled}>
        <legend className="text-[11px] font-medium text-port-text">Across the cuts</legend>
        <p className="mb-1 text-[11px] text-port-text-subtle">Compares the declared setups only; highlighted values change at a cut.</p>
        <ul className="space-y-1.5">
          {fieldRows.map((field) => {
            const changedIn = row.changed.includes(field.key);
            const inherited = camera.setup?.[field.key];
            const own = field.source === 'shot' ? camera.fields[field.key] : undefined;
            return (
              <li key={field.key} className="space-y-0.5">
                <div className="flex flex-wrap items-center gap-1.5">
                  <label htmlFor={`film-camera-field-${field.key}`} className={`text-[11px] ${changedIn ? 'font-medium text-port-text' : 'text-port-text-muted'}`}>
                    {field.label}
                  </label>
                  {field.source && <span className="text-[11px] text-port-text-subtle">{SOURCE_TEXT[field.source]}</span>}
                  {field.source === 'shot' && (
                    <button type="button" className="port-studio-btn text-[11px]" aria-label={`Reset ${field.label.toLowerCase()} to the setup`}
                      onClick={() => onEdit((state) => setShotCameraField(state, sceneId, field.key, undefined))}>
                      Reset
                    </button>
                  )}
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  <Neighbor row={previous} label="Before" value={before[field.key]} changed={changedIn} />
                  <div className={`min-w-0 flex-1 basis-36 rounded ${changedIn ? 'ring-1 ring-port-warning/60' : ''}`}>
                    <CameraFieldInput id={`film-camera-field-${field.key}`} field={field} value={own}
                      emptyLabel={inherited !== undefined ? `From setup: ${cameraFieldLabel(field.key, inherited)}` : 'From setup: not set'}
                      onChange={(value) => onEdit((state) => setShotCameraField(state, sceneId, field.key, value))} />
                  </div>
                  <Neighbor row={next} label="After" value={after[field.key]} changed={nextChanged.has(field.key)} />
                </div>
              </li>
            );
          })}
        </ul>
      </fieldset>
    </section>
  );
}

export default function FilmCameraPanel({ scenes, shot, finishing }) {
  const { cameras, shots, available, editCameras } = finishing;
  const rows = useMemo(() => filmCameraRows(scenes, cameras, shots), [scenes, cameras, shots]);
  const index = shot ? rows.findIndex((row) => row.sceneId === shot.sceneId) : -1;
  const disabled = !available;
  return (
    <div className="space-y-3">
      <FilmSaveError label="Camera setups" error={finishing.error} onRetry={finishing.retry} />
      {index >= 0 ? (
        <ShotCamera key={shot.sceneId} rows={rows} index={index} cameras={cameras} disabled={disabled} onEdit={editCameras} />
      ) : (
        <p className="text-[11px] text-port-text-muted">
          {shot ? 'Add a camera setup to plan where the camera is for each shot.' : 'Select a timed shot to set its camera.'}
        </p>
      )}
      <FilmCameraSetups scenes={scenes} cameras={cameras} shots={shots} disabled={disabled} onEdit={editCameras} />
    </div>
  );
}
