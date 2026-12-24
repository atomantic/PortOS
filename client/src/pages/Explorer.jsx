/**
 * Explorer page (Create → Explorer): drive toward a cast member, environment
 * or object by rounds of varied image options.
 *
 * `/explorer` is the board of starting points; `/explorer/:filename` dives
 * into one gallery image, showing the path that led to it and the options that
 * branch from it. The tree is the `explore` lineage in media history, so any
 * gallery image can be opened here and explored further.
 */

import { useState } from 'react';
import { useParams, useSearchParams } from '../lib/router/index.js';
import { Drama, Mountain, Package, SlidersHorizontal, Telescope } from '../components/icons';
import PageHeader from '../components/PageHeader';
import PageLayout from '../components/PageLayout';
import TabPills, { TabPanel } from '../components/ui/TabPills';
import { DEFAULT_EXPLORE_KIND, DEFAULT_VARIATION, EXPLORE_KINDS, EXPLORE_KIND_IDS, validVariation } from '../../../server/lib/conceptExplorer/conceptExplorer.js';
import { safeReadJsonStorage, safeWriteJsonStorage } from '../lib/safeStorage';
import ExplorerStart from '../components/explorer/ExplorerStart';
import ExplorerFocus from '../components/explorer/ExplorerFocus';
import { ExplorerSettings, exploreIconClass } from '../components/explorer/ExplorerParts';

const OPTIONS_KEY = 'portos.explorer.options';
const KIND_ICONS = { character: Drama, place: Mountain, object: Package };
const KIND_TABS = EXPLORE_KIND_IDS.map((id) => ({ id, label: EXPLORE_KINDS[id].label, icon: KIND_ICONS[id] }));

const readOptions = () => {
  const stored = safeReadJsonStorage(OPTIONS_KEY, null);
  return {
    imageMode: typeof stored?.imageMode === 'string' ? stored.imageMode : null,
    imageModelId: typeof stored?.imageModelId === 'string' ? stored.imageModelId : null,
    vary: stored?.vary !== false,
    castSheet: typeof stored?.castSheet === 'boolean' ? stored.castSheet : undefined,
    variationLevel: validVariation(stored?.variationLevel) ? stored.variationLevel : DEFAULT_VARIATION,
  };
};

export default function Explorer() {
  const { filename } = useParams();
  const [params, setParams] = useSearchParams();
  const kind = EXPLORE_KIND_IDS.includes(params.get('kind')) ? params.get('kind') : DEFAULT_EXPLORE_KIND;
  const [options, setOptions] = useState(readOptions);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const saveOptions = (next) => { setOptions(next); safeWriteJsonStorage(OPTIONS_KEY, next); };
  const setKind = (next) => setParams((prev) => {
    const updated = new URLSearchParams(prev);
    if (next === DEFAULT_EXPLORE_KIND) updated.delete('kind'); else updated.set('kind', next);
    return updated;
  }, { replace: true });

  return (
    <PageLayout
      header={(
        <PageHeader icon={Telescope} title="Explorer" actions={(
          <button type="button" aria-label="Image service and prompt writer" title="Image service and prompt writer" aria-expanded={settingsOpen}
            onClick={() => setSettingsOpen((open) => !open)} className={`${exploreIconClass} min-h-11 min-w-11 aria-expanded:text-port-accent`}>
            <SlidersHorizontal size={18} aria-hidden="true" />
          </button>
        )} />
      )}
      navigation={(!filename || settingsOpen) && (
        <div className="space-y-1 border-b border-port-border px-4 py-2 md:px-6">
          {!filename && <TabPills variant="pills" size="sm" ariaLabel="What to explore" controlsIdPrefix="explorer-panel" activeTab={kind} onChange={setKind} tabs={KIND_TABS} />}
          {settingsOpen && <ExplorerSettings options={options} onChange={saveOptions} />}
        </div>
      )}
      bodyKey={filename || 'board'}
      isolateBody={false}
    >
      {filename
        ? <ExplorerFocus key={filename} filename={filename} kind={kind} options={options} onOptionsChange={saveOptions} />
        : <TabPanel prefix="explorer-panel" tabId={kind} className="contents"><ExplorerStart kind={kind} options={options} onOptionsChange={saveOptions} /></TabPanel>}
    </PageLayout>
  );
}
