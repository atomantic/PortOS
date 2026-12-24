import LimitedTextarea, { isTextOverLimit } from '../../ui/LimitedTextarea.jsx';
import { inputClass } from '../controlClasses.js';
import { useState } from 'react';
import { Pencil, Save } from '../../icons';
import DirectionWordsFields, { wordsDraftFrom, wordsEditsFrom, wordsOverLimit } from './DirectionWordsFields.jsx';
import useSwapFocus from '../../../hooks/useSwapFocus.js';

const IMAGE_ROLES = ['background', 'texture', 'decoration', 'cutout'];

// Text fields the director edits directly, with the server's caps (musicVideoCastAndSetsDirectionEditSchema).
const PROTAGONIST_FIELDS = [
  ['construction', 'Construction', 1000, true], ['shapeLanguage', 'Shape language', 500], ['materials', 'Materials', 500],
  ['palette', 'Palette', 300], ['movement', 'Movement', 1000, true],
];
const WORLD_FIELDS = [
  ['layout', 'Layout', 1000, true], ['depth', 'Depth', 500], ['lighting', 'Lighting', 500], ['camera', 'Camera', 500], ['transitions', 'Transitions', 500],
];

// castAndSetsPlan.js#sheetViews layouts; a direction without one predates the standard sheet.
const SHEET_LAYOUTS = [
  ['standard', 'Standard: one face, headless front, back'],
  ['five-view', 'Five views: front, 3/4, profile, back, face'],
];

const draftFrom = (direction) => ({
  renderingMedium: direction.renderingMedium || '',
  sheetLayout: direction.sheetLayout || 'five-view',
  protagonist: {
    ...Object.fromEntries(PROTAGONIST_FIELDS.map(([key]) => [key, direction.protagonist?.[key] || ''])),
    expressions: (direction.protagonist?.expressions || []).join('\n'),
  },
  world: Object.fromEntries(WORLD_FIELDS.map(([key]) => [key, direction.world?.[key] || ''])),
  roles: Object.fromEntries((direction.sets || []).map((set) => [set.id, set.imageRole || 'background'])),
});

const lines = (text) => text.split('\n').map((line) => line.trim()).filter(Boolean);

/** Only what the director actually changed, in the PATCH body's shape. */
function editsFrom(direction, draft) {
  const base = draftFrom(direction);
  const pick = (keys, group) => Object.fromEntries(keys.filter((key) => draft[group][key] !== base[group][key]).map((key) => [key, draft[group][key]]));
  const protagonist = pick(PROTAGONIST_FIELDS.map(([key]) => key), 'protagonist');
  if (draft.protagonist.expressions !== base.protagonist.expressions) protagonist.expressions = lines(draft.protagonist.expressions);
  const world = pick(WORLD_FIELDS.map(([key]) => key), 'world');
  const sets = (direction.sets || []).filter((set) => draft.roles[set.id] !== base.roles[set.id]).map((set) => ({ id: set.id, imageRole: draft.roles[set.id] }));
  return {
    ...(draft.renderingMedium !== base.renderingMedium ? { renderingMedium: draft.renderingMedium } : {}),
    ...(draft.sheetLayout !== base.sheetLayout ? { sheetLayout: draft.sheetLayout } : {}),
    ...(Object.keys(protagonist).length ? { protagonist } : {}),
    ...(Object.keys(world).length ? { world } : {}),
    ...(sets.length ? { sets } : {}),
  };
}

/**
 * Direct edits to the people-sheet rendering medium and layout, or a procedural direction
 * (character construction, world rules and set image roles), saved through
 * the check-in's revision path. Only changed fields are sent; the parent keys
 * this by revision and direction so a saved (or regenerated) direction resets
 * the draft. The words (look, signature, rules, props, overlay concept) save
 * apart through `onSaveWords`, which keeps every image; `wordsOnly` (an
 * approved check-in) offers only that.
 */
export default function CastAndSetsDirectionEditor({ project, direction, busy, onSave, onSaveWords, wordsOnly = false }) {
  const procedural = direction.medium === 'procedural';
  const [open, setOpen] = useState(false);
  const openRef = useSwapFocus(open);
  const [draft, setDraft] = useState(() => draftFrom(direction));
  const [words, setWords] = useState(() => wordsDraftFrom(direction));
  const edits = editsFrom(direction, draft);
  const dirty = Object.keys(edits).length > 0;
  // A procedural direction edits its expressions with the rest of its rendering inputs.
  const wordEdits = wordsEditsFrom(direction, words, { skip: procedural ? ['expressions'] : [] });
  const wordsDirty = Object.keys(wordEdits).length > 0;
  const overLimit = [['protagonist', PROTAGONIST_FIELDS], ['world', WORLD_FIELDS]].some(([group, fields]) =>
    fields.some(([key, , limit, multiline]) => multiline && isTextOverLimit(draft[group][key], limit)));
  const idFor = (name) => `mv-cs-edit-${project.id}-${name}`;
  const setField = (group, key, value) => setDraft((d) => ({ ...d, [group]: { ...d[group], [key]: value } }));

  const field = (group, [key, label, max, long]) => {
    const id = idFor(`${group}-${key}`);
    const onChange = (e) => setField(group, key, e.target.value);
    return (
      <div key={`${group}-${key}`} className={long ? 'sm:col-span-2' : ''}>
        <label htmlFor={id} className="text-xs">{label}</label>
        {long
          ? <LimitedTextarea id={id} rows={2} limit={max} className={inputClass} value={draft[group][key]} onChange={onChange} />
          : <input id={id} type="text" maxLength={max} className={inputClass} value={draft[group][key]} onChange={onChange} />}
      </div>
    );
  };

  if (!open) {
    return (
      <button ref={openRef} type="button" disabled={busy} onClick={() => setOpen(true)} className="flex items-center gap-1 rounded px-3 py-1.5 text-sm min-h-[44px] pointer-fine:sm:min-h-0 border border-port-border disabled:opacity-50">
        <Pencil size={14} aria-hidden="true" /> {wordsOnly ? 'Correct direction words' : 'Edit direction'}
      </button>
    );
  }
  return (
    <fieldset ref={openRef} disabled={busy} className="w-full min-w-0 space-y-3 rounded border border-port-border p-2">
      <legend className="px-1 text-xs text-port-text-muted">{wordsOnly ? 'Correct direction words' : 'Edit direction'}</legend>
      {!wordsOnly && <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        {!procedural && <div className="sm:col-span-2">
          <label htmlFor={idFor('renderingMedium')} className="text-xs">People-sheet rendering medium</label>
          <textarea id={idFor('renderingMedium')} rows={2} className={inputClass} value={draft.renderingMedium}
            onChange={(e) => setDraft((d) => ({ ...d, renderingMedium: e.target.value }))} />
          <p className="text-xs text-port-text-muted">Sent verbatim, separate from scene lighting and grading. Each age can override it in its image editor. Empty uses legacy inference: recognized media from the scene look or project style, otherwise photorealistic editorial photography. Inference cannot recognize every medium; set one here before regenerating.</p>
          {draft.renderingMedium.length > 500 && <p role="alert" className="text-xs text-port-warning">Rendering medium exceeds 500 characters. Shorten it before saving.</p>}
        </div>}
        {!procedural && <div className="sm:col-span-2">
          <label htmlFor={idFor('sheetLayout')} className="text-xs">Character sheet layout</label>
          <select id={idFor('sheetLayout')} className={inputClass} value={draft.sheetLayout}
            onChange={(e) => setDraft((d) => ({ ...d, sheetLayout: e.target.value }))}>
            {SHEET_LAYOUTS.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select>
          <p className="text-xs text-port-text-muted">Changing it re-renders every character sheet and the images built on them.</p>
        </div>}
        {procedural && PROTAGONIST_FIELDS.map((f) => field('protagonist', f))}
        {procedural && <div className="sm:col-span-2">
          <label htmlFor={idFor('expressions')} className="text-xs">Expressions (one per line)</label>
          <textarea id={idFor('expressions')} rows={3} className={inputClass} value={draft.protagonist.expressions} onChange={(e) => setField('protagonist', 'expressions', e.target.value)} />
        </div>}
        {procedural && WORLD_FIELDS.map((f) => field('world', f))}
      </div>}
      {!wordsOnly && procedural && (direction.sets || []).length > 0 && (
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          {direction.sets.map((set) => (
            <div key={set.id}>
              <label htmlFor={idFor(`role-${set.id}`)} className="text-xs">Image role · {set.name}</label>
              <select id={idFor(`role-${set.id}`)} className={inputClass} value={draft.roles[set.id]} onChange={(e) => setDraft((d) => ({ ...d, roles: { ...d.roles, [set.id]: e.target.value } }))}>
                {IMAGE_ROLES.map((role) => <option key={role} value={role}>{role}</option>)}
              </select>
            </div>
          ))}
        </div>
      )}
      {onSaveWords && (
        <div className="space-y-2">
          <p className="text-xs font-medium">Words</p>
          <DirectionWordsFields draft={words} setDraft={setWords} idPrefix={idFor('words')} omit={procedural ? ['expressions'] : []} />
        </div>
      )}
      {!wordsOnly && <p className="text-xs text-port-text-muted">Saving revises this check-in. Only images whose prompt changes are re-rendered.</p>}
      <div className="flex flex-wrap items-center gap-2">
        {!wordsOnly && (
          <button type="button" disabled={!dirty || overLimit || draft.renderingMedium.length > 500} onClick={() => onSave(edits).then((res) => { if (res) setOpen(false); })} className="port-btn port-btn-primary flex gap-1 min-h-[44px] pointer-fine:sm:min-h-0">
            <Save size={14} aria-hidden="true" /> Save direction
          </button>
        )}
        {onSaveWords && (
          <>
            <button type="button" disabled={!wordsDirty || wordsOverLimit(words)} onClick={() => onSaveWords(wordEdits).then((res) => { if (res) setOpen(false); })} className={`port-btn ${wordsOnly ? 'port-btn-primary' : 'port-btn-secondary'} flex gap-1 min-h-[44px] pointer-fine:sm:min-h-0`}>
              <Save size={14} aria-hidden="true" /> Save words only
            </button>
            <span className="text-xs text-port-text-muted">Keeps every image. Later shots use the new words.</span>
          </>
        )}
        <button type="button" onClick={() => { setDraft(draftFrom(direction)); setWords(wordsDraftFrom(direction)); setOpen(false); }} className="rounded px-3 py-1.5 text-sm min-h-[44px] pointer-fine:sm:min-h-0 text-port-text-muted">Cancel</button>
      </div>
    </fieldset>
  );
}
