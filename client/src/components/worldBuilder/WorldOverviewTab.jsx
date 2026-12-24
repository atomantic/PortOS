import { useState } from 'react';
import { Link } from '../../lib/router/index.js';
import { Trash2 } from '../icons';
import WorldAgentsSection from './WorldAgentsSection';
import FormField from '../ui/FormField';
import InlineConfirmRow from '../ui/InlineConfirmRow';
import LimitedTextarea, { isTextOverLimit } from '../ui/LimitedTextarea.jsx';
import UniverseMoodBoardPicker, { useStyleSourceLists } from '../media/UniverseMoodBoardPicker';
import { inputCls, labelCls } from '../musicVideo/blender/blenderStyles.js';
import useAsyncAction from '../../hooks/useAsyncAction';
import useImageRenderSettings from '../../hooks/useImageRenderSettings';
import { RENDER_TARGET, modeLabel } from '../../lib/imageGenModes';
import { formatDateTime } from '../../lib/formatters';
import { boardIdFromChoice } from '../../lib/styleSourceChoice.js';
import { overviewEdited, savedOverview } from '../../lib/worldBuilder.js';
import { deleteWorldProject, updateWorldProject } from '../../services/apiWorldBuilder.js';

const DESCRIPTION_LIMIT = 2000;

const LOCAL_DEPTH = 'local-depth';

/** Which image model makes the world's depth and normal maps (#25619): any edit-capable backend, or depth on this machine. */
function MapSourceField({ project, saving, onSave }) {
  const { backends } = useImageRenderSettings({ target: RENDER_TARGET.UNIVERSE_CHARACTER_SHEET, needsInputImages: true });
  const { depthProvider, mapSource } = project;
  const options = [...backends.map((b) => [b.id, b.label]), [LOCAL_DEPTH, 'This machine (Depth Anything V2 Small, depth only)']];
  // A saved backend that is not offered stays visible so the page shows what is stored.
  if (!options.some(([id]) => id === depthProvider)) options.unshift([depthProvider, `${modeLabel(depthProvider)}${mapSource.ready ? '' : ' (not enabled)'}`]);
  return (
    <section aria-labelledby="world-map-source" className="min-w-0 space-y-2 border-t border-port-border pt-4">
      <h2 id="world-map-source" className="text-sm font-medium text-port-text">Maps</h2>
      <FormField label="Make views and maps with" labelClassName={labelCls}
        hint="With local depth, the image service chosen for the catalog draws the views and normal maps.">
        <select value={depthProvider} disabled={saving} onChange={(event) => onSave({ depthProvider: event.target.value })} className={inputCls}>
          {options.map(([id, label]) => <option key={id} value={id}>{label}</option>)}
        </select>
      </FormField>
      {(!mapSource.ready || project.imageSource?.reason) && (
        <div role="status" className="flex min-w-0 flex-wrap items-center gap-2 text-xs text-port-warning">
          <p>{mapSource.reason || project.imageSource.reason} Choose a service above or open <Link to="/media/image?settings=1" className="underline">Media Gen Settings</Link>.</p>
          {backends.length > 0 && (
            <button type="button" className="port-btn port-btn-secondary text-xs" disabled={saving} onClick={() => onSave({ depthProvider: backends[0].id })}>Use {backends[0].label}</button>
          )}
        </div>
      )}
    </section>
  );
}

/**
 * A World Project's name and description, who does its work, its linked style,
 * where its maps come from, and deleting it.
 * `draft` holds only edited fields, so a change made elsewhere shows in the rest.
 */
export default function WorldOverviewTab({ project, draft, setDraft, onSaved, onDeleted }) {
  const lists = useStyleSourceLists();
  const [confirming, setConfirming] = useState(false);
  const { styleSnapshot } = project.style;
  const shown = { ...savedOverview(project), ...draft };
  const changed = (keys) => overviewEdited(project, draft, keys);
  const detailsDirty = changed(['name', 'description']);
  const detailsValid = shown.name.trim() && !isTextOverLimit(shown.description, DESCRIPTION_LIMIT);
  const styleDirty = changed(['universeId', 'moodBoardChoice']);
  const edit = (patch) => setDraft((current) => ({ ...current, ...patch }));

  const [save, saving] = useAsyncAction(async (keys, patch) => {
    onSaved(await updateWorldProject(project.id, patch, { silent: true }));
    setDraft((current) => Object.fromEntries(Object.entries(current).filter(([key]) => !keys.includes(key))));
  }, { errorMessage: 'Could not save the world' });
  const saveDetails = () => save(['name', 'description'], { name: shown.name.trim(), description: shown.description.trim() });
  const saveStyle = () => save(['universeId', 'moodBoardChoice'], {
    style: { universeId: shown.universeId || null, moodBoardId: boardIdFromChoice(shown.moodBoardChoice) },
  });
  const [remove, removing] = useAsyncAction(async () => {
    await deleteWorldProject(project.id, { silent: true });
    onDeleted();
  }, { errorMessage: 'Could not delete the world' });

  return (
    <div className="max-w-3xl min-w-0 space-y-5">
      <form aria-label="World details" onSubmit={(event) => { event.preventDefault(); if (detailsDirty && detailsValid && !saving) saveDetails(); }}>
        <fieldset disabled={saving} className="min-w-0 space-y-3">
          <FormField label="Name" labelClassName={labelCls}>
            <input value={shown.name} maxLength={120} onChange={(event) => edit({ name: event.target.value })} className={inputCls} />
          </FormField>
          <FormField label="Description" labelClassName={labelCls}>
            <LimitedTextarea autoSize value={shown.description} limit={DESCRIPTION_LIMIT} rows={3} onChange={(event) => edit({ description: event.target.value })} className={inputCls} />
          </FormField>
          <button type="submit" className="port-btn port-btn-primary" disabled={!detailsDirty || !detailsValid}>Save details</button>
        </fieldset>
      </form>

      <WorldAgentsSection project={project} onSaved={onSaved} />

      <form aria-label="Style" className="border-t border-port-border pt-4" onSubmit={(event) => { event.preventDefault(); if (!saving) saveStyle(); }}>
        <fieldset disabled={saving} className="min-w-0 space-y-3">
          <h2 className="text-sm font-medium text-port-text">Style</h2>
          <p className="text-xs text-port-text-muted">Saving copies the style of the universe and mood board into this world. Later edits to them change nothing here until you refresh the copy.</p>
          <UniverseMoodBoardPicker lists={lists} universeId={shown.universeId} moodBoardChoice={shown.moodBoardChoice}
            onUniverseChange={(universeId) => edit({ universeId })} onBoardChoiceChange={(moodBoardChoice) => edit({ moodBoardChoice })}
            idPrefix="world-style" labelClass={labelCls} inputClass={inputCls} />
          <button type="submit" className="port-btn port-btn-secondary" disabled={!styleDirty && !styleSnapshot}>
            {styleDirty || !styleSnapshot ? 'Save style' : 'Refresh style copy'}
          </button>
          {styleSnapshot && (
            <details className="min-w-0 rounded border border-port-border p-2 text-xs">
              <summary className="cursor-pointer text-port-text">Saved style copy, {formatDateTime(styleSnapshot.capturedAt)}</summary>
              {[['Universe', styleSnapshot.universe], ['Mood board', styleSnapshot.moodBoard]].map(([label, source]) => source && (
                <section key={label} aria-label={`${label} style copy`} className="mt-2 min-w-0">
                  <h3 className="font-medium text-port-text">{label}: {source.name}</h3>
                  <p className="mt-1 whitespace-pre-wrap break-words text-port-text-muted">{source.text || 'It has no style text yet.'}</p>
                </section>
              ))}
            </details>
          )}
        </fieldset>
      </form>

      <MapSourceField project={project} saving={saving} onSave={(patch) => save([], patch)} />

      <section aria-label="Delete world" className="min-w-0 space-y-2 border-t border-port-border pt-4">
        <button type="button" className="port-btn port-btn-danger" disabled={confirming || removing} onClick={() => setConfirming(true)}>
          <Trash2 size={14} aria-hidden="true" /> {removing ? 'Deleting…' : 'Delete world'}
        </button>
        {confirming && (
          <InlineConfirmRow autoFocus aria-label={`Confirm deleting ${project.name}`}
            question={`Delete "${project.name}"? Its running work stops.`}
            description={`The linked universe, mood board, items and Blender models are kept${project.scene?.filmId ? ', and its scene film stays in Productions' : ''}.`}
            onConfirm={() => { setConfirming(false); remove(); }} onCancel={() => setConfirming(false)} />
        )}
      </section>
    </div>
  );
}
