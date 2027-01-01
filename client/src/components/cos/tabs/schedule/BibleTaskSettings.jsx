import { useEffect } from 'react';
import useFieldDraft, { REFUSED, refuseFailed } from '../../../../hooks/useFieldDraft';
import useListResource from '../../../../hooks/useListResource';
import { commitOnEnter } from '../../../../lib/a11yKeyboard';
import { listUniverseNames } from '../../../../services/apiNavNames';
import { BIBLE_DESCRIBE_DEPTHS, BIBLE_DESCRIBE_SCOPES, BIBLE_ENTRY_BOUNDS, BIBLE_IMAGE_SCOPES } from '../../../../../../server/lib/cos/bibleTaskOptions.js';
import ListLoadError from '../../../ui/ListLoadError';
import ToggleChip from '../../../ui/ToggleChip';
import TaskSettingSelect from './TaskSettingSelect';

// Per scope: the choice's label, then one entry and several as the next-run line names them.
const DESCRIBE_SCOPES = {
  all: ['Characters, places and objects', 'entry', 'entries'],
  characters: ['Characters', 'character', 'characters'],
  places: ['Places', 'place', 'places'],
  objects: ['Objects', 'object', 'objects'],
};
const IMAGE_SCOPES = {
  all: ['Everything', 'entry', 'entries'],
  variations: ['Variations', 'variation', 'variations'],
  sheets: ['Composite sheets', 'composite sheet', 'composite sheets'],
  canon: ['Characters, places and objects', 'character, place or object', 'characters, places and objects'],
};
const DEPTHS = { core: 'Core fields only', full: 'Every field of the sheet' };
const DEFAULTS = { universeId: 'all', scope: 'all', depth: 'full', maxEntries: BIBLE_ENTRY_BOUNDS.default, requireDescribed: false };

const loadUniverses = () => listUniverseNames({ silent: true });

/** Settings of the two scheduled bible tasks: which universe, what to fill, how much per run. */
export default function BibleTaskSettings({ taskType, metadata, onChange, onDirtyChange }) {
  const images = taskType === 'universe-bible-images';
  const scopes = images ? IMAGE_SCOPES : DESCRIBE_SCOPES;
  const values = { ...DEFAULTS, ...metadata };
  const { items: universes, state, error, retry } = useListResource(loadUniverses);
  const { min, max } = BIBLE_ENTRY_BOUNDS;
  const entries = useFieldDraft(values.maxEntries, (text) => {
    const count = Math.round(Number(text));
    if (!text.trim() || !Number.isFinite(count)) return REFUSED;
    return refuseFailed(onChange('maxEntries', Math.min(max, Math.max(min, count))));
  });
  useEffect(() => {
    onDirtyChange(entries.isDirty);
    return () => onDirtyChange(false);
  }, [entries.isDirty, onDirtyChange]);

  const oneUniverse = values.universeId !== 'all';
  const universe = universes.find(({ id }) => id === values.universeId);
  const universeGone = oneUniverse && state === 'ready' && !universe;
  // Only canon entries can lack a description; a variation or a sheet is made from one.
  const canRequireDescribed = images && ['all', 'canon'].includes(values.scope);

  const [, one, several] = scopes[values.scope] ?? scopes.all;
  const lack = !images ? `with blank ${values.depth === 'core' ? 'core ' : ''}fields`
    : `without an image${canRequireDescribed && values.requireDescribed ? ', skipping those without a description' : ''}`;
  const where = oneUniverse ? `in ${universe?.name || 'the saved universe'}` : 'in the first universe that has some';
  const nextRun = `Next run: up to ${values.maxEntries} ${values.maxEntries === 1 ? one : several} ${lack}, ${where}.`;

  return (
    <section aria-label="Bible task settings" className="space-y-3">
      <TaskSettingSelect id="bible-task-universe" label="Universe" value={values.universeId}
        options={[['all', 'All universes'], ...universes.map(({ id, name }) => [id, name || id])]}
        missingText={universeGone ? 'Saved universe (unavailable)' : 'Saved universe'}
        onChange={(value) => onChange('universeId', value)} />
      {state === 'error' && <ListLoadError what="universes" error={error} onRetry={retry} />}
      <TaskSettingSelect id="bible-task-scope" label={images ? 'What to render' : 'What to describe'} value={values.scope}
        options={(images ? BIBLE_IMAGE_SCOPES : BIBLE_DESCRIBE_SCOPES).map((scope) => [scope, scopes[scope][0]])}
        onChange={(value) => onChange('scope', value)} />
      {!images && <TaskSettingSelect id="bible-task-depth" label="Depth" value={values.depth}
        options={BIBLE_DESCRIBE_DEPTHS.map((depth) => [depth, DEPTHS[depth]])}
        onChange={(value) => onChange('depth', value)} />}
      <label htmlFor="bible-task-entries" className="block text-sm text-port-text">
        Entries per run ({min} to {max})
        <input id="bible-task-entries" type="number" inputMode="numeric" min={min} max={max}
          value={entries.value} onChange={entries.onChange} onBlur={entries.onBlur} onKeyDown={commitOnEnter}
          className="mt-1 block w-24 bg-port-bg border border-port-border rounded p-2 text-sm" />
      </label>
      {canRequireDescribed && <div className="flex">
        <ToggleChip id="bible-task-described" label="Only entries with a description" checked={values.requireDescribed}
          onToggle={() => onChange('requireDescribed', !values.requireDescribed)} />
      </div>}
      {universeGone
        ? <p role="status" className="text-xs text-port-warning">The saved universe no longer exists, so a run does nothing. Choose another one.</p>
        : <p className="text-xs text-port-text-muted">{nextRun}</p>}
    </section>
  );
}
