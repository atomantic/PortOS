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
import { Drama, Mountain, Package, Telescope } from '../components/icons';
import PageHeader from '../components/PageHeader';
import PageLayout from '../components/PageLayout';
import TabPills from '../components/ui/TabPills';
import { DEFAULT_EXPLORE_KIND, EXPLORE_KINDS, EXPLORE_KIND_IDS } from '../../../server/lib/conceptExplorer/conceptExplorer.js';
import { safeReadJsonStorage, safeWriteJsonStorage } from '../lib/safeStorage';
import ExplorerStart from '../components/explorer/ExplorerStart';
import ExplorerFocus from '../components/explorer/ExplorerFocus';
import { ExplorerSettings } from '../components/explorer/ExplorerParts';

const OPTIONS_KEY = 'portos.explorer.options';
const KIND_ICONS = { character: Drama, place: Mountain, object: Package };
const KIND_TABS = EXPLORE_KIND_IDS.map((id) => ({ id, label: EXPLORE_KINDS[id].label, icon: KIND_ICONS[id] }));

const readOptions = () => {
  const stored = safeReadJsonStorage(OPTIONS_KEY, null);
  return {
    imageMode: typeof stored?.imageMode === 'string' ? stored.imageMode : null,
    imageModelId: typeof stored?.imageModelId === 'string' ? stored.imageModelId : null,
    vary: stored?.vary !== false,
  };
};

export default function Explorer() {
  const { filename } = useParams();
  const [params, setParams] = useSearchParams();
  const kind = EXPLORE_KIND_IDS.includes(params.get('kind')) ? params.get('kind') : DEFAULT_EXPLORE_KIND;
  const [options, setOptions] = useState(readOptions);
  const saveOptions = (next) => { setOptions(next); safeWriteJsonStorage(OPTIONS_KEY, next); };
  const setKind = (next) => setParams((prev) => {
    const updated = new URLSearchParams(prev);
    if (next === DEFAULT_EXPLORE_KIND) updated.delete('kind'); else updated.set('kind', next);
    return updated;
  }, { replace: true });

  return (
    <PageLayout
      header={<PageHeader icon={Telescope} title="Explorer" subtitle="Describe an idea, get varied options, and keep diving into the one you like until it is ready for the catalog." />}
      navigation={(
        <div className="space-y-2 border-b border-port-border px-4 py-3 md:px-6">
          {!filename && <TabPills variant="pills" size="sm" ariaLabel="What to explore" activeTab={kind} onChange={setKind} tabs={KIND_TABS} />}
          {/* Open on the board; folded beside a picked image so the image stays above the fold. */}
          <details key={filename ? 'picked' : 'board'} open={!filename}>
            <summary className="min-h-11 cursor-pointer content-center text-xs text-gray-400">Image service and prompt writer</summary>
            <ExplorerSettings options={options} onChange={saveOptions} />
          </details>
        </div>
      )}
      bodyKey={filename || 'board'}
    >
      {filename
        ? <ExplorerFocus key={filename} filename={filename} kind={kind} options={options} />
        : <ExplorerStart kind={kind} options={options} />}
    </PageLayout>
  );
}
