import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { Link, useParams, useNavigate, useSearchParams } from '../lib/router/index.js';
import { getNotesVaults, scanNotesVault } from '../services/apiNotes.js';
import { BookOpen, Search, Network, FileText, BarChart3, Activity } from '../components/icons';
import LoadFailedState from '../components/ui/LoadFailedState';
import FullDiskAccessSteps from '../components/ui/FullDiskAccessSteps';
import ListLoadError from '../components/ui/ListLoadError';
import PageSkeleton from '../components/ui/PageSkeleton';
import PageHeader from '../components/PageHeader';
import TabPills, { TabPanel } from '../components/ui/TabPills';
import useMounted from '../hooks/useMounted';

import WikiOverviewTab from '../components/wiki/tabs/OverviewTab';
import WikiBrowseTab from '../components/wiki/tabs/BrowseTab';
import WikiSearchTab from '../components/wiki/tabs/SearchTab';
import WikiGraphTab from '../components/wiki/tabs/GraphTab';
import WikiLogTab from '../components/wiki/tabs/LogTab';
import { getPageNavTabs } from '../../../server/lib/navManifest.js';
import { KNOWLEDGE_COPY } from '../../../server/lib/ui/copyGlossary.js';
import { buildPageNavTabs } from '../lib/pageNavTabs.js';

// Icon per tab id. The manifest (`tabGroup: 'wiki'`) owns id/label/order —
// this page owns only how each tab looks; the page-local "Overview" label
// (vs. the manifest's "Wiki") comes from the manifest's `tabLabel`. Throws at
// import time on drift.
const TAB_PRESENTATION = {
  overview: { icon: BarChart3 },
  browse: { icon: FileText },
  search: { icon: Search },
  graph: { icon: Network },
  log: { icon: Activity },
};

export const TABS = buildPageNavTabs(getPageNavTabs('wiki'), TAB_PRESENTATION, 'Wiki');

const SCAN_PAGE = 1000;

export default function Wiki() {
  const { tab } = useParams();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const activeTab = tab || 'overview';
  // The selected vault lives in the URL (?vault=<id>) so reload/share/⌘K/voice restore it.
  const vaultParam = searchParams.get('vault');

  const [vaults, setVaults] = useState([]);
  const [vaultsFailed, setVaultsFailed] = useState(false);
  const [loading, setLoading] = useState(true);
  const [noteSnapshot, setNoteSnapshot] = useState(null);
  const mountedRef = useMounted();
  const scanSequence = useRef(0);
  const [scan, setScan] = useState(null);

  const loadVaults = useCallback(async () => {
    const data = await getNotesVaults({ silent: true }).catch(() => null);
    setVaultsFailed(data === null);
    if (data) setVaults(data);
    setLoading(false);
  }, []);

  // Selection is derived FROM the URL: an explicit ?vault= wins, otherwise fall
  // back to the first vault. A param that matches no vault is a stale/deleted id.
  const selectedVault = useMemo(
    () => (vaultParam ? vaults.find(v => v.id === vaultParam) : vaults[0]) || null,
    [vaultParam, vaults]
  );
  const selectedVaultId = selectedVault?.id || null;
  const vaultNotFound = !loading && vaults.length > 0 && !!vaultParam && !selectedVault;
  // Each visit owns its data, including A -> B -> A while an old A scan is
  // still running. Do not show the previous vault's list during the new scan.
  const vaultScopeRef = useRef(null);
  if (vaultScopeRef.current?.id !== selectedVaultId) vaultScopeRef.current = { id: selectedVaultId };
  const vaultScope = vaultScopeRef.current;
  const scanStatus = scan?.scope === vaultScope ? scan.status : 'loading';
  const scanError = scan?.scope === vaultScope ? scan.error : null;
  const fullDiskAccess = scanError?.code === 'MACOS_ACCESS_DENIED' ? scanError.context?.fullDiskAccess : null;
  const notes = useMemo(() => noteSnapshot?.scope === vaultScope ? noteSnapshot.notes : [], [noteSnapshot, vaultScope]);

  // Selection handler writes the id to the URL; the tab route param is untouched.
  const selectVault = useCallback((id) => {
    setSearchParams(prev => {
      const next = new URLSearchParams(prev);
      next.set('vault', id);
      return next;
    }, { replace: true });
  }, [setSearchParams]);

  const clearVaultParam = useCallback(() => {
    setSearchParams(prev => {
      const next = new URLSearchParams(prev);
      next.delete('vault');
      return next;
    }, { replace: true });
  }, [setSearchParams]);

  const loadNotes = useCallback(async () => {
    if (!vaultScope.id || !mountedRef.current || vaultScopeRef.current !== vaultScope) return;
    const sequence = ++scanSequence.current;
    const isCurrent = () => mountedRef.current && vaultScopeRef.current === vaultScope && scanSequence.current === sequence;
    setScan(previous => ({
      scope: vaultScope, status: 'loading', error: previous?.scope === vaultScope ? previous.error : null,
    }));
    // A scan page holds at most 1,000 notes, newest edit first, so a larger vault
    // needs every page before wiki pages can be counted or browsed.
    const collected = [];
    let page = null;
    do {
      const { data, error } = await scanNotesVault(vaultScope.id, { limit: SCAN_PAGE, ...(collected.length ? { offset: collected.length } : {}), silent: true })
        .then(data => ({ data }), error => ({ error }));
      if (!isCurrent()) return;
      if (!data) {
        setScan({ scope: vaultScope, status: 'failed', error });
        return;
      }
      page = data;
      collected.push(...page.notes);
    } while (page.notes.length && collected.length < page.total);
    setNoteSnapshot({ scope: vaultScope, notes: collected });
    setScan({ scope: vaultScope, status: 'ready', error: null });
  }, [vaultScope, mountedRef]);

  useEffect(() => {
    loadVaults();
  }, [loadVaults]);

  useEffect(() => {
    if (selectedVaultId) loadNotes();
  }, [selectedVaultId, loadNotes]);

  const wikiNotes = useMemo(() => notes.filter(n => n.folder === 'wiki' || n.path.startsWith('wiki/')), [notes]);
  const rawNotes = useMemo(() => notes.filter(n => n.path.startsWith('raw/')), [notes]);

  const stats = useMemo(() => {
    const byFolder = {};
    for (const note of wikiNotes) {
      const parts = note.folder?.split('/') || [];
      const category = parts[1] || 'root';
      byFolder[category] = (byFolder[category] || 0) + 1;
    }
    return {
      total: wikiNotes.length,
      sources: byFolder.sources || 0,
      entities: byFolder.entities || 0,
      concepts: byFolder.concepts || 0,
      comparisons: byFolder.comparisons || 0,
      synthesis: byFolder.synthesis || 0,
      queries: byFolder.queries || 0,
      rawSources: rawNotes.length
    };
  }, [wikiNotes, rawNotes]);

  const handleRefresh = useCallback(() => {
    loadNotes();
  }, [loadNotes]);

  const handleWikiNoteCreated = useCallback((note, folder) => {
    setNoteSnapshot(previous => ({
      scope: vaultScope,
      notes: [{ ...note, folder }, ...(previous?.scope === vaultScope
        ? previous.notes.filter(item => item.path !== note.path)
        : [])],
    }));
    loadNotes();
  }, [vaultScope, loadNotes]);

  if (loading) {
    return (
      <PageSkeleton
        header="bar"
        label="Loading wiki"
        fullHeight
        // Browse and Graph own their own viewport-fill layout and take no body padding.
        padded={activeTab !== 'browse' && activeTab !== 'graph'}
        bodyClassName="p-4"
        titleWidthClass="w-24"
        showSubtitle
        tabs={TABS.length}
        cards={3}
        sidebar={false}
      />
    );
  }

  if (vaultsFailed && vaults.length === 0) {
    return (
      <LoadFailedState
        title="Could not load Obsidian vaults."
        hint="Retry. This does not mean no vault is connected."
        onRetry={loadVaults}
      />
    );
  }

  if (vaults.length === 0) {
    return (
      <div className="flex flex-col items-center justify-center h-full text-gray-500">
        <BookOpen size={48} className="mb-3 opacity-30" />
        <p className="text-sm">No Obsidian vaults connected</p>
        <p className="text-xs mt-1">Go to <Link to="/brain/notes" className="text-port-accent hover:underline">Brain &gt; Notes</Link> to connect a vault first</p>
      </div>
    );
  }

  if (vaultNotFound) {
    return (
      <div className="flex flex-col items-center justify-center h-full text-gray-500">
        <BookOpen size={48} className="mb-3 opacity-30" />
        <p className="text-sm">Vault not found</p>
        <p className="text-xs mt-1">The selected vault is no longer available.</p>
        <button
          type="button"
          onClick={clearVaultParam}
          className="mt-3 px-3 py-1.5 rounded-lg border border-port-border bg-port-card text-xs font-medium text-port-accent hover:border-port-accent/50 hover:text-white transition-colors"
        >
          Show default vault
        </button>
      </div>
    );
  }

  const renderTabContent = () => {
    switch (activeTab) {
      case 'browse':
        return <WikiBrowseTab key={selectedVaultId} vaultId={selectedVaultId} notes={wikiNotes} rawNotes={rawNotes} allNotes={notes} onRefresh={handleRefresh} onNoteCreated={handleWikiNoteCreated} />;
      case 'search':
        return <WikiSearchTab key={selectedVaultId} vaultId={selectedVaultId} onRefresh={handleRefresh} />;
      case 'graph':
        return fullDiskAccess ? null : <WikiGraphTab key={selectedVaultId} vaultId={selectedVaultId} />;
      case 'log':
        return <WikiLogTab vaultId={selectedVaultId} allNotes={notes} />;
      default:
        return <WikiOverviewTab vaultId={selectedVaultId} stats={stats} notes={wikiNotes} allNotes={notes} onRefresh={handleRefresh} scanStatus={scanStatus} scanError={scanError} />;
    }
  };

  return (
    <div className="flex flex-col h-full">
      <PageHeader
        icon={BookOpen}
        title="Wiki"
        subtitle={KNOWLEDGE_COPY.wikiSubtitle}
        actions={
          <>
            <span className="text-sm text-gray-500">{scanStatus === 'ready' ? stats.total : '—'} wiki pages</span>
            <span className="text-sm text-gray-500">{scanStatus === 'ready' ? stats.rawSources : '—'} sources</span>
            {vaults.length > 1 && (
              <select
                aria-label="Vault"
                value={selectedVaultId || ''}
                onChange={e => selectVault(e.target.value)}
                className="bg-port-bg border border-port-border rounded px-2 py-1 text-sm text-white"
              >
                {vaults.map(v => (
                  <option key={v.id} value={v.id}>{v.name}</option>
                ))}
              </select>
            )}
          </>
        }
      />

      <TabPills tabs={TABS} activeTab={activeTab} onChange={(id) => navigate({ pathname: `/wiki/${id}`, search: searchParams.toString() })} mobileCompact ariaLabel="Wiki sections" controlsIdPrefix="wiki-panel" />

      {fullDiskAccess ? (
        <div role="alert" className="m-3 space-y-3 rounded-lg border border-port-error/30 bg-port-error/5 p-3 text-sm">
          <p className="text-port-error">Could not load this vault's notes. {scanError.message}</p>
          <FullDiskAccessSteps recheckFolderAccess target={fullDiskAccess} onRecheck={loadNotes} rechecking={scanStatus === 'loading'} />
        </div>
      ) : (scanStatus === 'failed' || scanError) && (
        <ListLoadError what="this vault's notes" error={scanError} onRetry={loadNotes} retrying={scanStatus === 'loading'} className="m-3" />
      )}

      {/* Tab content — Browse and Graph manage their own viewport-fill layout,
          so they get a bare flex-fill parent (no padding/scroll) instead of the padded scroller. */}
      <TabPanel prefix="wiki-panel" tabId={activeTab} className={activeTab === 'browse' || activeTab === 'graph' ? 'flex-1 min-h-0 flex' : 'flex-1 overflow-auto p-4'}>
        {renderTabContent()}
      </TabPanel>
    </div>
  );
}
