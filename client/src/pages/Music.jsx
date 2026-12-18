/**
 * Music studio — generate and organize music with local OSS tools.
 *
 * A hub for the music feature: the stepped **Generate** designer, **DAW** (code editing, multi-track
 * arrangement, mixing and bounce), **Artists** (reusable
 * musical personas, like Authors), **Albums** (ordered track collections with
 * cover art), and **Tracks** (singles or album members, with audio).
 *
 * Tabbed via URL param (`/music/:tab`) per the linkable-routes convention, so a
 * tab is deep-linkable and survives reload. `tab` defaults to `generate`.
 */

import { Suspense } from 'react';
import { useParams, useNavigate, Navigate } from '../lib/router/index.js';
import { Mic, Disc3, AudioLines, AudioWaveform, Wand2 } from '../components/icons';
import PageHeader from '../components/PageHeader';
import TabPills, { TabPanel } from '../components/ui/TabPills';
import PageSkeleton from '../components/ui/PageSkeleton';
import { lazyWithReload } from '../lib/lazyWithReload';
import { getPageNavTabs } from '../../../server/lib/navManifest.js';
import { buildPageNavTabs } from '../lib/pageNavTabs.js';

const ArtistsManager = lazyWithReload(() => import('../components/music/ArtistsManager'));
const AlbumsManager = lazyWithReload(() => import('../components/music/AlbumsManager'));
const TracksManager = lazyWithReload(() => import('../components/music/TracksManager'));
const MusicDesigner = lazyWithReload(() => import('../components/music/MusicDesigner'));
const DawStudio = lazyWithReload(() => import('../components/music/daw/DawStudio'));

// Icon per tab id. The manifest (`tabGroup: 'music'`) owns id/label/order —
// this page owns only how each tab looks; the short page-local labels (vs the
// manifest's "Music Designer"/"Music Artists"/… , which need the "Music"
// qualifier to be unambiguous in ⌘K) come from the manifest's `tabLabel`.
// Throws at import time on drift.
const TAB_PRESENTATION = {
  generate: { icon: Wand2 },
  daw: { icon: AudioWaveform },
  artists: { icon: Mic },
  albums: { icon: Disc3 },
  tracks: { icon: AudioLines },
};

export const TABS = buildPageNavTabs(getPageNavTabs('music'), TAB_PRESENTATION, 'Music');

const VALID = new Set(TABS.map((t) => t.id));

export default function Music({ daw = false }) {
  const { tab } = useParams();
  const navigate = useNavigate();
  const active = daw ? 'daw' : tab || 'generate';
  // The DAW is a full-screen studio: no title bar, no padding around them.
  const studio = active === 'daw';
  // Unknown tab → redirect to the default rather than render an empty shell.
  if (!VALID.has(active)) return <Navigate to="/music/generate" replace />;

  return (
    <div className="flex h-full flex-col">
      {!studio && <PageHeader icon={Mic} title="Music" />}
      {/* The studios drop the visible title bar for height; keep a level-one heading for screen readers. */}
      {studio && <h1 className="sr-only">Music DAW</h1>}

      {/* Selection lives in the URL (`/music/:tab`) — TabPills drives onChange
          callbacks rather than links, so we navigate() to keep the route canonical
          and deep-linkable. */}
      <TabPills
        tabs={TABS}
        activeTab={active}
        onChange={(id) => navigate(`/music/${id}`)}
        size={studio ? 'sm' : 'md'}
        mobileCompact
        ariaLabel="Music sections"
        controlsIdPrefix="music-panel"
      />

      <TabPanel
        prefix="music-panel"
        tabId={active}
        className={`flex-1 min-h-0 ${studio ? 'flex flex-col overflow-hidden' : 'overflow-auto p-4'}`}
      >
        <Suspense fallback={<PageSkeleton header="none" label="Loading music section" cards={3} sidebar={false} />}>
          {active === 'generate' && <MusicDesigner />}
          {active === 'daw' && <DawStudio />}
          {active === 'artists' && <ArtistsManager />}
          {active === 'albums' && <AlbumsManager />}
          {active === 'tracks' && <TracksManager />}
        </Suspense>
      </TabPanel>
    </div>
  );
}
