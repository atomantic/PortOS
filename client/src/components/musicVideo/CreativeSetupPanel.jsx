import { inputClass, reviewAnchorStyle } from './controlClasses.js';
import { sortByLabel } from '../../lib/sortByLabel.js';
import { activeMusicVideoSubjects } from '../../../../server/lib/musicVideo/musicVideoCastSelection.js';
import { useEffect, useState } from 'react';
import { musicVideoToolPolicyConflict } from '../../../../server/lib/musicVideo/musicVideoMediumPlan.js';
import { MUSIC_VIDEO_SUBJECT_DESCRIPTION_MAX as SUBJECT_DESCRIPTION_MAX } from '../../../../server/lib/musicVideo/musicVideoSubjectLimits.js';
import { universeStyleRefusal } from '../../../../server/lib/universe/universeVisualStyle.js';
import { formatCount } from '../../lib/formatters.js';
import { Link } from '../../lib/router/index.js';
import { listUniverseNames, getUniverse } from '../../services/apiUniverseBuilder.js';
import { uuidv4 } from '../../lib/uuid.js';
import { pullUniverseCanonReferences } from '../../lib/musicVideoUniverseRefs.js';
import CharacterStylePicker from './CharacterStylePicker.jsx';
import IngredientPicker from '../IngredientPicker.jsx';
import { ingredientPath } from '../../lib/creativeLibraries.js';
import { VideoCastLinksDisclosure } from './cast/VideoCastLinks.jsx';
import { MUSIC_VIDEO_MAX_SUBJECTS } from '../../lib/musicVideoUniverseRefs.js';

// Past this many choices a plain select stops being scannable, so a name filter appears.
const PICKER_FILTER_THRESHOLD = 12;
const kinds = [['character', 'Cast'], ['place', 'Places'], ['object', 'Objects']];
const fields = { character: 'characters', place: 'places', object: 'objects' };
// Unchecked subjects are saved to these catalog pages on Cast & Sets approval
// and offered by the importer; `localOnly` opts a subject out of both.
const catalogPages = { character: 'Casting', place: 'Environments', object: 'Objects' };

// A catalog record as a canon-shaped entry, so its image joins the look
// references the same way a universe entry's does. Attached catalog media wins.
// No canonId: that names an entry in this video's own universe.
const catalogEntry = (ingredient) => {
  const payload = ingredient.payload || {};
  return {
    ingredientId: ingredient.id,
    name: ingredient.name,
    primaryImageRef: ingredient.thumbnailKey || payload.primaryImageRef || null,
    imageRefs: Array.isArray(payload.imageRefs) ? payload.imageRefs : [],
  };
};

// The setup as the project has it. `bases` holds each linked subject's description as it was read here, so the
// server can tell a catalog record that changed since; `canon` holds the source entries picked in the form.
const savedSetup = (concept) => {
  const subjects = concept?.subjects || [];
  return {
    universeId: concept?.universeId || '',
    characterStyleId: concept?.characterStyleId || '',
    subjects,
    bases: Object.fromEntries(subjects.filter((subject) => subject.ingredientId).map((subject) => [subject.id, subject.description || ''])),
    canon: [],
  };
};
const setupKey = ({ universeId, characterStyleId, subjects }) => JSON.stringify([universeId, characterStyleId, subjects]);

/**
 * Project-owned snapshots: changing source canon never silently recasts a video.
 *
 * The page locks its other controls while `onPendingChange(true)` holds, so only something to save counts:
 * an open form nobody has changed is not unsaved work. Until then it shows what the project has, so a cast
 * saved from another step is never overwritten by the copy this form opened with.
 */
export default function CreativeSetupPanel({ project, onSave, onPendingChange, onCastLinked }) {
  // Null until the director opens or closes the form.
  const [opened, setOpened] = useState(null);
  // Null until something in it differs from what is saved.
  const [draft, setDraft] = useState(null);
  const [lists, setLists] = useState({ universes: [] });
  const [universe, setUniverse] = useState(null);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [replanning, setReplanning] = useState(false);
  const [error, setError] = useState('');
  const [newKind, setNewKind] = useState('character');
  const [newName, setNewName] = useState('');
  const [newDescription, setNewDescription] = useState('');
  const [pickFilter, setPickFilter] = useState({});
  const [catalogKind, setCatalogKind] = useState(null);
  const saved = savedSetup(project.concept);
  const { universeId, characterStyleId, subjects, bases, canon } = draft || saved;
  const edit = (change) => setDraft((current) => {
    const next = change(current || saved);
    return setupKey(next) === setupKey(saved) ? null : next;
  });
  const changed = !!draft || !!newName.trim() || !!newDescription.trim();
  // A project with nothing configured opens straight into the editor; there is nothing to "edit" yet.
  const editing = opened ?? (changed || !(saved.subjects.length || saved.characterStyleId));
  const pending = changed || saving;
  const universeReady = !universeId || (!loading && universe?.id === universeId);
  const refusal = universeReady && universe ? universeStyleRefusal(universe) : null;
  const activeSubjects = activeMusicVideoSubjects({ subjects });
  const overlongSubjects = subjects.filter((subject) => (subject.description || '').length > SUBJECT_DESCRIPTION_MAX);
  const idFor = (name) => `mv-creative-${project.id}-${name}`;
  // The saved tools and policy disagree (no video tool, yet generated footage is still planned).
  // Shown, never auto-fixed: approved plans and sheets stay as saved until the director replans.
  const conflict = musicVideoToolPolicyConflict(project);

  useEffect(() => {
    onPendingChange(pending);
    return () => onPendingChange(false);
  }, [pending, onPendingChange]);

  useEffect(() => {
    if (!editing) return undefined;
    let active = true;
    listUniverseNames({ silent: true })
      .then((universes) => { if (active) setLists({ universes }); })
      .catch((err) => { if (active) setError(err.message); });
    return () => { active = false; };
  }, [editing]);

  useEffect(() => {
    if (!editing || !universeId) { setUniverse(null); setLoading(false); return undefined; }
    let active = true;
    setLoading(true);
    setUniverse(null);
    getUniverse(universeId, { silent: true })
      .then((value) => { if (active) setUniverse(value); })
      .catch((err) => { if (active) setError(err.message); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [editing, universeId]);

  const begin = () => {
    setError('');
    setOpened(true);
  };
  const close = () => {
    setDraft(null);
    setNewName('');
    setNewDescription('');
    setError('');
    setOpened(false);
  };
  const makeSubject = (existing, kind, name, description, source) => ({ id: `mvc-${uuidv4()}`, kind, name: name.trim().slice(0, 120), description: description || '', ...(kind === 'character' ? { role: existing.some((s) => s.kind === 'character') ? 'supporting' : 'protagonist' } : {}), ...(source?.id ? { canonId: source.id } : {}), ...(source?.ingredientId ? { ingredientId: source.ingredientId } : {}) });
  const add = (kind, name, description, source) => {
    if (!name.trim() || subjects.length >= MUSIC_VIDEO_MAX_SUBJECTS) return;
    const subject = makeSubject(subjects, kind, name, description, source);
    edit((d) => ({
      ...d,
      subjects: [...d.subjects, subject],
      bases: subject.ingredientId ? { ...d.bases, [subject.id]: subject.description } : d.bases,
      canon: source ? [...d.canon, { subjectId: subject.id, kind, entry: source }] : d.canon,
    }));
  };
  const replan = () => {
    setReplanning(true);
    setError('');
    return onSave({ productionPolicy: { strategy: 'code-first', maxGeneratedVideoPercent: 0 } })
      .catch((err) => setError(err.message || 'Could not replan the production policy'))
      .finally(() => setReplanning(false));
  };
  const save = async () => {
    if (!universeReady) { setError('Wait for the selected universe to load before saving.'); return; }
    if (refusal) { setError(refusal.message); return; }
    if (overlongSubjects.length) { setError('Shorten the highlighted descriptions before saving.'); return; }
    // A half-typed new subject is refused rather than silently dropped; a complete one is saved with the rest.
    const pendingName = newName.trim();
    const pendingDescription = newDescription.trim();
    if (!!pendingName !== !!pendingDescription) { setError('Fill in both the name and description of the new subject, or clear them, before saving.'); return; }
    if (pendingName && subjects.length >= MUSIC_VIDEO_MAX_SUBJECTS) { setError(`A video holds up to ${MUSIC_VIDEO_MAX_SUBJECTS} subjects; clear the new subject or remove one.`); return; }
    const allSubjects = pendingName ? [...subjects, makeSubject(subjects, newKind, newName, newDescription)] : subjects;
    setSaving(true);
    setError('');
    // Blank lines in a character's "always visible" list are editing leftovers, not details.
    const savedSubjects = allSubjects.map(({ requiredDetails, ...subject }) => {
      const details = (requiredDetails || []).map((line) => line.trim()).filter(Boolean);
      return details.length ? { ...subject, requiredDetails: details } : subject;
    });
    const concept = { subjects: savedSubjects, universeId: universeId || null, characterStyleId: characterStyleId || null };
    const picked = { characters: [], places: [], objects: [] };
    for (const item of canon) {
      if (subjects.some((s) => s.id === item.subjectId)) picked[fields[item.kind]].push(item.entry);
    }
    const pulled = pullUniverseCanonReferences(picked, project.visualSpec?.references || []);
    const catalogDescriptionBases = subjects.filter((subject) => subject.ingredientId && Object.hasOwn(bases, subject.id))
      .map((subject) => ({ subjectId: subject.id, description: bases[subject.id] }));
    return onSave({ concept, catalogDescriptionBases, ...(pulled.added ? { visualSpec: { references: pulled.next } } : {}) }).then(close).catch((err) => setError(err.message || 'Could not save creative setup')).finally(() => setSaving(false));
  };

  return <section id="mv-creative-setup" tabIndex={-1} style={reviewAnchorStyle} className="bg-port-card border border-port-border rounded-lg p-3 space-y-3 min-w-0 break-words" aria-label="Creative setup">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h3 className="text-sm font-medium">Character style, universe, cast, places &amp; objects</h3>
      {!editing && <button type="button" onClick={begin} aria-label={subjects.length || project.concept?.characterStyleId ? 'Edit creative direction' : undefined} className="text-sm text-port-accent min-h-[44px] rounded border border-port-border px-3 py-2 hover:bg-port-accent/10">{subjects.length || project.concept?.characterStyleId ? 'Edit' : 'Set up creative direction'}</button>}
    </div>
    {!editing && project.concept?.characterStyleId && <p className="text-xs">Character style: {project.concept.characterStyle?.split(':')[0] || project.concept.characterStyleId}</p>}
    {!editing ? <p className="text-xs text-port-text-muted">{subjects.length ? subjects.map((s) => `${s.name}${!activeSubjects.includes(s) ? ' (alternate)' : ''}${s.role === 'protagonist' ? ' (protagonist)' : s.role === 'band' ? ' (band)' : ''}`).join(' · ') : 'Create the band or protagonist, choose a universe, and select the places and objects that anchor the story.'}</p> : <fieldset disabled={saving} className="space-y-3 min-w-0">
      <p className="text-xs text-port-text-muted">Save this setup before planning or generating. Editing a linked description also updates its catalog record; other canon and style settings remain snapshots.</p>
      <div className="grid grid-cols-1 gap-3">
        <CharacterStylePicker project={project} idFor={idFor} value={characterStyleId} onChange={(id) => edit((d) => ({ ...d, characterStyleId: id }))} />
        <div><label htmlFor={idFor('universe')} className="text-xs">Universe</label>
          <select id={idFor('universe')} className={inputClass} value={universeId} onChange={(e) => {
            const nextId = e.target.value;
            if (nextId === universeId) return;
            setUniverse(null);
            setLoading(!!nextId);
            edit((d) => ({ ...d, universeId: nextId }));
            setError('');
          }}>
            <option value="">No universe</option>
            {universeId && !lists.universes.some((u) => u.id === universeId) && <option value={universeId}>Selected universe</option>}
            {sortByLabel(lists.universes).map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}
          </select>
          {refusal && (
            <p className="text-xs text-port-error mt-1" role="alert">
              {refusal.message}
            </p>
          )}
          {universeId && <Link className="text-xs text-port-accent" target="_blank" to={`/universes/${encodeURIComponent(universeId)}`}>Edit universe canon</Link>}
        </div>
      </div>
      {loading && <p className="text-xs">Loading canon…</p>}
      {universeReady && universe && <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">{kinds.map(([kind, label]) => {
        const available = (universe[fields[kind]] || []).filter((entry) => !subjects.some((s) => s.kind === kind && (s.canonId === entry.id || (entry.ingredientId && s.ingredientId === entry.ingredientId))));
        const query = (pickFilter[kind] || '').trim().toLowerCase();
        const shown = query ? available.filter((entry) => (entry.name || '').toLowerCase().includes(query)) : available;
        return <div key={kind}>
          <label htmlFor={idFor(`pick-${kind}`)} className="text-xs">Select {label.toLowerCase()}</label>
          {available.length > PICKER_FILTER_THRESHOLD && <input type="search" aria-label={`Filter ${label.toLowerCase()} by name`} placeholder={`Filter ${available.length} by name…`} value={pickFilter[kind] || ''} onChange={(e) => setPickFilter((f) => ({ ...f, [kind]: e.target.value }))} className={`${inputClass} mb-1`} />}
          <select id={idFor(`pick-${kind}`)} value="" className={inputClass} disabled={subjects.length >= MUSIC_VIDEO_MAX_SUBJECTS} onChange={(e) => {
            const entry = (universe[fields[kind]] || []).find((item) => item.id === e.target.value);
            if (entry) add(kind, entry.name, entry.physicalDescription || entry.description, entry);
          }}><option value="">{query ? `${shown.length} of ${available.length} match…` : 'Add from universe…'}</option>{sortByLabel(shown).map((entry) => <option key={entry.id} value={entry.id}>{entry.name}</option>)}</select>
        </div>;
      })}</div>}
      <div className="flex flex-wrap items-center gap-x-3" role="group" aria-label="Add from catalog">
        <span className="text-xs text-port-text-muted">From the catalog:</span>
        {kinds.map(([kind, label]) => <button key={kind} type="button" disabled={subjects.length >= MUSIC_VIDEO_MAX_SUBJECTS} onClick={() => setCatalogKind(kind)} className="text-sm text-port-accent min-h-[44px] rounded border border-port-border px-3 py-2 hover:bg-port-accent/10 disabled:opacity-50">Add {label.toLowerCase()}</button>)}
      </div>
      <IngredientPicker
        open={!!catalogKind}
        type={catalogKind || undefined}
        excludeIds={subjects.map((s) => s.ingredientId).filter(Boolean)}
        onClose={() => setCatalogKind(null)}
        onSelect={(ingredient) => {
          const kind = catalogKind;
          setCatalogKind(null);
          if (!ingredient || !kind) return;
          const payload = ingredient.payload || {};
          add(kind, ingredient.name || '', payload.physicalDescription || payload.description || '', catalogEntry(ingredient));
        }}
      />
      <p className="text-xs text-port-text-muted">Cast entries with the same name are alternates; choose one to use. Up to {MUSIC_VIDEO_MAX_SUBJECTS} subjects. Selected canon images are added as look references when space is available; enable “Condition frames” in Look references to use their pixels.</p>
      <ul className="space-y-2">{subjects.map((subject) => <li key={subject.id} className="border border-port-border rounded p-2 space-y-1">
        <div className="flex flex-wrap items-center gap-2"><span className="text-sm min-w-0 flex-1 break-words">{subject.name} · {subject.kind}</span>
          {subject.kind === 'character' && <><label htmlFor={idFor(subject.id)} className="sr-only">Role for {subject.name}</label><select id={idFor(subject.id)} className="bg-port-bg border border-port-border rounded text-xs" value={subject.role || 'supporting'} onChange={(e) => edit((d) => ({ ...d, subjects: d.subjects.map((s) => s.id === subject.id ? { ...s, role: e.target.value } : s) }))}><option value="protagonist">Protagonist</option><option value="band">Band</option><option value="supporting">Supporting</option></select></>}
          {subject.kind === 'character' && subjects.filter(s => s.kind === 'character' && s.name.trim() === subject.name.trim()).length > 1 && <div className="flex items-center gap-2 min-h-[44px]">
            <input type="radio" id={idFor(`active-${subject.id}`)} name={idFor(`active-role-${subject.name}`)} checked={activeSubjects.includes(subject)} onChange={() => edit(d => ({ ...d, subjects: d.subjects.map(s => s.kind === 'character' && s.name.trim() === subject.name.trim() ? { ...s, active: s.id === subject.id } : s) }))} />
            <label htmlFor={idFor(`active-${subject.id}`)} className="text-xs">Use this alternate</label>
          </div>}
          <button type="button" aria-label={`Remove ${subject.name}`} className="ml-auto text-xs text-port-error min-h-[44px]" onClick={() => edit((d) => ({ ...d, subjects: d.subjects.filter((s) => s.id !== subject.id) }))}>Remove</button>
        </div>
        {subject.ingredientId
          ? <Link className="text-xs text-port-accent" target="_blank" to={ingredientPath({ id: subject.ingredientId, type: subject.kind })}>Open in catalog</Link>
          : <div className="flex items-center gap-2 min-h-[32px]"><input id={idFor(`local-${subject.id}`)} type="checkbox" checked={!!subject.localOnly} onChange={(e) => edit((d) => ({ ...d, subjects: d.subjects.map((s) => (s.id === subject.id ? { ...s, localOnly: e.target.checked || undefined } : s)) }))} /><label htmlFor={idFor(`local-${subject.id}`)} className="text-xs text-port-text-muted">Don&apos;t save to {catalogPages[subject.kind]}</label></div>}
        <label htmlFor={idFor(`description-${subject.id}`)} className="sr-only">Description for {subject.name}</label>
        <textarea id={idFor(`description-${subject.id}`)} aria-describedby={idFor(`description-count-${subject.id}`)} rows={2} className={inputClass} value={subject.description || ''} onChange={(e) => edit((d) => ({ ...d, subjects: d.subjects.map((s) => s.id === subject.id ? { ...s, description: e.target.value } : s) }))} />
        <p id={idFor(`description-count-${subject.id}`)} className={`text-xs ${(subject.description || '').length > SUBJECT_DESCRIPTION_MAX ? 'text-port-error' : 'text-port-text-muted'}`}>
          {formatCount((subject.description || '').length)} / {formatCount(SUBJECT_DESCRIPTION_MAX)} characters{(subject.description || '').length > SUBJECT_DESCRIPTION_MAX ? ' — shorten before saving' : ''}
        </p>
        {subject.kind === 'character' && <>
          <label htmlFor={idFor(`details-${subject.id}`)} className="block text-xs">Always visible in frames, one per line</label>
          <textarea id={idFor(`details-${subject.id}`)} aria-describedby={idFor(`details-hint-${subject.id}`)} rows={2} className={inputClass} placeholder="e.g. Silver watch on the left wrist" value={(subject.requiredDetails || []).join('\n')} onChange={(e) => edit((d) => ({ ...d, subjects: d.subjects.map((s) => (s.id === subject.id ? { ...s, requiredDetails: e.target.value.split('\n').slice(0, 8).map((line) => line.slice(0, 200)) } : s)) }))} />
          <p id={idFor(`details-hint-${subject.id}`)} className="text-xs text-port-text-muted">A frame Check fails a still that is missing one of these on {subject.name}. Up to 8 lines.</p>
        </>}
      </li>)}</ul>
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
        <div><label htmlFor={idFor('kind')} className="text-xs">Create for this video</label><select id={idFor('kind')} className={inputClass} value={newKind} onChange={(e) => setNewKind(e.target.value)}>{kinds.map(([kind, label]) => <option key={kind} value={kind}>{label}</option>)}</select></div>
        <div><label htmlFor={idFor('name')} className="text-xs">Name</label><input id={idFor('name')} maxLength={120} className={inputClass} value={newName} onChange={(e) => setNewName(e.target.value)} /></div>
      </div>
      <label htmlFor={idFor('description')} className="block text-xs">Appearance / description</label><textarea id={idFor('description')} aria-describedby={idFor('description-count')} rows={2} className={inputClass} value={newDescription} onChange={(e) => setNewDescription(e.target.value)} />
      <p id={idFor('description-count')} className={`text-xs ${newDescription.length > SUBJECT_DESCRIPTION_MAX ? 'text-port-error' : 'text-port-text-muted'}`}>
        {formatCount(newDescription.length)} / {formatCount(SUBJECT_DESCRIPTION_MAX)} characters{newDescription.length > SUBJECT_DESCRIPTION_MAX ? ' — shorten before saving' : ''}
      </p>
      <button type="button" className="text-port-accent text-sm min-h-[44px] rounded border border-port-border px-3 py-2 hover:bg-port-accent/10 disabled:opacity-50" disabled={!newName.trim() || subjects.length >= MUSIC_VIDEO_MAX_SUBJECTS || newDescription.length > SUBJECT_DESCRIPTION_MAX} onClick={() => { add(newKind, newName, newDescription); setNewName(''); setNewDescription(''); }}>Add to production</button>
      <div className="flex flex-wrap gap-3"><button type="button" onClick={save} disabled={!universeReady || !!refusal || newDescription.length > SUBJECT_DESCRIPTION_MAX || !!overlongSubjects.length} className="port-btn port-btn-primary">{saving ? 'Saving…' : 'Save creative setup'}</button><button type="button" onClick={close} className="text-sm">Cancel</button></div>
    </fieldset>}
    {!editing && subjects.length > 0 && <VideoCastLinksDisclosure
      summary={`Catalog links (${formatCount(subjects.filter((s) => s.ingredientId).length)} of ${formatCount(subjects.length)} linked)`}
      summaryClassName="min-h-[44px] flex items-center cursor-pointer text-xs text-port-accent"
      defaultOpen={subjects.some((s) => !s.ingredientId && !s.localOnly)}
      projectId={project.id} universeId={project.concept?.universeId || null} onLinked={onCastLinked} idPrefix={idFor('link')} />}
    {!editing && project.productionPolicy?.strategy === 'code-first' && <p className="text-xs text-port-text-muted">Code-first plan · generated video allowance {formatCount(project.productionPolicy.maxGeneratedVideoPercent, { maximumFractionDigits: 3 })}% of final song time</p>}
    {!editing && conflict && <div role="status" className="rounded border border-port-warning/60 p-2 space-y-1">
      <p className="text-xs text-port-warning">{conflict.message}</p>
      <p className="text-xs text-port-text-muted">Generated video is not dispatched without a video tool. Existing approved plans and check-in sheets stay as saved until you replan.</p>
      <button type="button" onClick={replan} disabled={replanning} className="text-sm text-port-accent min-h-[44px] rounded border border-port-border px-3 py-2 hover:bg-port-accent/10 disabled:opacity-50">{replanning ? 'Replanning…' : 'Replan as code-first, no generated video'}</button>
    </div>}
    {error && <p role="alert" className="text-sm text-port-error">{error}</p>}
  </section>;
}
