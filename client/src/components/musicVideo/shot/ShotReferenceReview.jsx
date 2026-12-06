import { useId, useRef, useState } from 'react';
import { activeMusicVideoSubjects } from '../../../../../server/lib/musicVideo/musicVideoCastSelection.js';
import { sceneCatalogSubjectIds } from '../../../../../server/lib/musicVideo/musicVideoConditioning.js';
import { SHOT_SHEET_CHARACTERS_MAX, shotSheetOptions } from '../../../../../server/lib/musicVideo/musicVideoShotSheet.js';
import CatalogShotReferenceProblems from '../CatalogShotReferenceProblems.jsx';

const SUBJECT_GROUPS = [['character', 'Cast'], ['place', 'Environments'], ['object', 'Objects']];
const BUTTON = 'min-h-11 rounded border border-port-border px-2 hover:bg-port-border/40 disabled:opacity-50 pointer-fine:sm:min-h-8';
const INPUT = 'min-h-11 min-w-0 w-full rounded border border-port-border bg-port-card px-2 pointer-fine:sm:min-h-8';
const nameKey = (name) => name?.trim().toLowerCase();

function SubjectGroup({ heading, subjects }) {
  return (
    <div className="min-w-0">
      <h4 className="font-semibold text-port-text">{heading}</h4>
      {subjects.length === 0 ? <p className="text-port-text-muted">None identified</p> : (
        <ul>
          {subjects.map(subject => (
            <li key={subject.id} className="min-w-0 break-words">
              <details>
                <summary className="cursor-pointer">{subject.name}{subject.omitted && ' (excluded)'}</summary>
                <p className="pl-3 text-port-text-muted">{subject.source}</p>
                {!subject.omitted && (
                  <p className="pl-3 text-port-text-muted">
                    Frame: {subject.frame.join(', ') || 'No separate reference'}<br />
                    Clip: {subject.clip.join(', ') || 'No separate reference'}
                  </p>
                )}
              </details>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function AddSubject({ label, options, disabled, onAdd }) {
  return (
    <select aria-label={label} className={INPUT} value="" disabled={disabled || !options.length}
      onChange={event => {
        const subject = options.find(entry => entry.id === event.target.value);
        if (subject) onAdd(subject);
      }}>
      <option value="">{label}</option>
      {options.map(subject => <option key={subject.id} value={subject.id}>{subject.name}</option>)}
    </select>
  );
}

function ShotSubjectsEditor({ project, scene, plan, disabled, onSave, saving, onSaving }) {
  const locationId = useId();
  const sheet = scene.shotSheet || {};
  const [locationDraft, setLocationDraft] = useState(null);
  const [saveFailed, setSaveFailed] = useState(false);
  const savePending = useRef(false);
  const subjects = activeMusicVideoSubjects(project.concept).filter(subject => subject.name);
  const omitted = scene.omittedCatalogSubjectIds || [];
  const objectIds = sheet.objectIds || [];
  const located = sheet.location || '';
  const location = locationDraft ?? located;
  const automaticIds = new Set(sceneCatalogSubjectIds(project, scene));
  const appears = new Set([
    ...automaticIds,
    ...(plan?.subjects || []).filter(subject => !subject.omitted).map(subject => subject.id),
  ]);
  const catalogNames = new Map((project.castAndSets?.catalogCheckin?.items || []).map(item => [item.subjectId, item.name]));
  const matches = (subject, name) => [subject?.name, subject?.id, subject?.ingredientId, catalogNames.get(subject?.id)]
    .some(value => value && nameKey(value) === nameKey(name));
  const cast = subjects.filter(subject => subject.kind === 'character');
  const names = sheet.characters ?? cast.filter(subject => automaticIds.has(subject.id)).map(subject => subject.name);
  const locked = disabled || saving;
  const save = async (patch) => {
    if (disabled || savePending.current) return false;
    savePending.current = true;
    onSaving(true);
    setSaveFailed(false);
    try {
      if (await onSave(scene.sceneId, patch) !== false) return true;
    } catch {
      // Keep the current controls and draft available for another attempt.
    } finally {
      savePending.current = false;
      onSaving(false);
    }
    setSaveFailed(true);
    return false;
  };
  const include = (subject) => omitted.includes(subject.id)
    ? { omittedCatalogSubjectIds: omitted.filter(id => id !== subject.id) } : {};
  const exclude = (id) => ({ omittedCatalogSubjectIds: [...omitted, id] });
  const addCast = (subject) => save({
    shotSheetFields: { characters: names.some(name => matches(subject, name)) ? names : [...names, subject.name] },
    ...include(subject),
  });
  const removeCast = (name) => {
    const subject = cast.find(entry => matches(entry, name));
    return save({
      shotSheetFields: { characters: names.filter(entry => entry !== name) },
      ...(subject && !omitted.includes(subject.id) ? exclude(subject.id) : {}),
    });
  };
  const saveLocation = async (event) => {
    event.preventDefault();
    const next = location.trim();
    if (next === located) { setLocationDraft(null); return; }
    const place = subjects.find(subject => subject.kind === 'place' && matches(subject, next));
    const saved = await save({
      shotSheetFields: { location: next },
      ...(scene.setReference && scene.setReference.subjectId !== place?.id ? { setReference: null } : {}),
      ...(place ? include(place) : {}),
    });
    if (saved) setLocationDraft(null);
  };
  const editables = (kind) => subjects.filter(subject => subject.kind === kind && (appears.has(subject.id)
    || omitted.includes(subject.id) || objectIds.includes(subject.id)));
  const toggles = (entries) => entries.map(subject => {
    const excluded = omitted.includes(subject.id);
    return (
      <li key={subject.id} className="flex flex-wrap items-center gap-x-2">
        <span className="min-w-0 break-words">{subject.name}{excluded && ' (excluded)'}</span>
        <button type="button" className={BUTTON} disabled={locked} aria-label={`${excluded ? 'Restore' : 'Exclude'} ${subject.name}`}
          onClick={() => save(excluded ? include(subject) : exclude(subject.id))}>{excluded ? 'Restore' : 'Exclude'}</button>
      </li>
    );
  });
  const addableCast = cast.filter(subject => {
    const listed = names.some(name => matches(subject, name));
    return omitted.includes(subject.id) ? listed || names.length < SHOT_SHEET_CHARACTERS_MAX
      : !listed && names.length < SHOT_SHEET_CHARACTERS_MAX;
  });
  return (
    <fieldset className="min-w-0 space-y-2" disabled={locked} aria-label="Edit shot subjects" aria-busy={saving}>
      <div className="grid gap-3 @lg:grid-cols-3">
        <div className="min-w-0 space-y-1">
          <h4 className="font-semibold">Cast</h4>
          <ul className="space-y-1">
            {names.filter(name => !cast.some(subject => omitted.includes(subject.id) && matches(subject, name))).map(name => (
              <li key={name} className="flex flex-wrap items-center gap-x-2">
                <span className="min-w-0 break-words">{name}</span>
                <button type="button" className={BUTTON} aria-label={`Remove ${name} from cast`} onClick={() => removeCast(name)}>Remove</button>
              </li>
            ))}
            {toggles(cast.filter(subject => appears.has(subject.id) && !omitted.includes(subject.id) && !names.some(name => matches(subject, name))))}
          </ul>
          <AddSubject label="Add or restore cast" options={addableCast} disabled={locked} onAdd={addCast} />
        </div>
        <form className="min-w-0 space-y-1" onSubmit={saveLocation}>
          <label className="block font-semibold" htmlFor={locationId}>Shot-sheet location</label>
          <input id={locationId} className={INPUT} maxLength={200} list={`${locationId}-choices`}
            value={location} onChange={event => setLocationDraft(event.target.value)} />
          <datalist id={`${locationId}-choices`}>
            {shotSheetOptions(project, 'location').map(value => <option key={value} value={value} />)}
          </datalist>
          <button type="submit" className={BUTTON} disabled={locked || location.trim() === located}>Save location</button>
          <ul className="space-y-1">{toggles(editables('place'))}</ul>
        </form>
        <div className="min-w-0 space-y-1">
          <h4 className="font-semibold">Objects</h4>
          <ul className="space-y-1">{toggles(editables('object'))}</ul>
          <AddSubject label="Add object" options={subjects.filter(subject => subject.kind === 'object'
            && !appears.has(subject.id) && !objectIds.includes(subject.id) && !omitted.includes(subject.id))}
            disabled={locked} onAdd={subject => save({ shotSheetFields: { objectIds: [...objectIds, subject.id] } })} />
        </div>
      </div>
      <p className="text-port-text-muted">Excluding a subject removes its dedicated references and structured details from future renders. Edit any mentions in the shot prompts separately.</p>
      {saving && <p role="status" className="text-port-text-muted">Saving shot changes…</p>}
      {saveFailed && <p role="alert" className="text-port-error">Could not save shot changes. Try the edit again.</p>}
    </fieldset>
  );
}

export default function ShotReferenceReview({ catalog, sceneId, scene, project, disabled, onSave, onSaving, saving,
  onEditFrameReferences, onEditClipReferences, referenceLane, onReferenceTarget }) {
  const [editing, setEditing] = useState(false);
  const canEdit = Boolean(scene && project && onSave);
  const checkin = catalog?.checkin;
  const plan = checkin?.shotReferenceSubjects?.[sceneId];
  if (!catalog) return null;
  return (
    <section aria-label="Cast and sets for this shot" className="@container min-w-0 space-y-2 rounded border border-port-border bg-port-bg p-3 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-semibold text-port-text">Cast &amp; Sets for this shot</h3>
        <div className="flex flex-wrap gap-1">
          {canEdit && <button type="button" className={BUTTON} aria-expanded={editing} onClick={() => setEditing(open => !open)}>
            {editing ? 'Close subject editor' : 'Edit cast, location & objects'}
          </button>}
          {onEditFrameReferences && <button type="button" className={BUTTON} aria-expanded={referenceLane === 'frames'} onClick={onEditFrameReferences}>Frame references{plan && ` · ${plan.frameMode}`}</button>}
          {onEditClipReferences && <button type="button" className={BUTTON} aria-expanded={referenceLane === 'clip'} onClick={onEditClipReferences}>Clip references{plan && ` · ${plan.clipMode}`}</button>}
        </div>
      </div>
      {referenceLane && <fieldset disabled={disabled || saving} className="min-w-0 rounded border border-port-border p-2">
        <legend className="px-1 font-medium">{referenceLane === 'frames' ? 'Frame reference picks' : 'Clip reference picks'}</legend>
        <div key={referenceLane} ref={onReferenceTarget} />
      </fieldset>}
      {catalog.error ? (
        <p role="alert" className="text-port-error">{catalog.error}{' '}
          <button type="button" className={BUTTON} onClick={catalog.retry}>Retry</button>
        </p>
      ) : !checkin ? <p className="text-port-text-muted">Checking shot references…</p> : !plan ? (
        <p className="text-port-text-muted">{checkin.problems?.length ? 'Resolve the catalog problems in Cast & Sets to see the shot breakdown.' : 'No catalog reference breakdown is available for this shot.'}</p>
      ) : !editing && (
        <>
          {plan.plannedLocation && <p><span className="font-medium text-port-text">Shot-sheet location:</span> {plan.plannedLocation}</p>}
          <div className="grid gap-2 @lg:grid-cols-3">
            {SUBJECT_GROUPS.map(([kind, heading]) => <SubjectGroup key={kind} heading={heading} subjects={plan.subjects.filter(subject => subject.kind === kind)} />)}
          </div>
        </>
      )}
      {canEdit && <div hidden={!editing}>
        <ShotSubjectsEditor project={project} scene={scene} plan={plan} disabled={disabled || catalog.repairing}
          onSave={onSave} onSaving={onSaving} saving={saving} />
      </div>}
      <CatalogShotReferenceProblems checkin={checkin} sceneId={sceneId} disabled={disabled || saving || catalog.repairing}
        repairError={catalog.repairError} onRepair={catalog.repair} />
    </section>
  );
}
