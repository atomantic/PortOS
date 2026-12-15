import { useCallback, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from '../lib/router/index.js';
import { AudioLines, Plus } from '../components/icons';
import PageHeader from '../components/PageHeader';
import Drawer from '../components/Drawer';
import useContainerWidth from '../hooks/useContainerWidth';
import { usePagedCollection } from '../hooks/usePagedCollection';
import { useSocketResource } from '../hooks/useSocketResource';
import { listUniverseNames, getUniverse } from '../services/apiUniverseBuilder';
import { listStudioVoices, getStudioVoice, getVoiceStudioStatus } from '../services/apiVoice';
import { getVoiceDesign } from '../services/apiVoiceDesigns';
import { VoiceLibraryPanel, VoiceWorkspace, VoiceEnginePanel, VoiceCharacterTarget, buttonClass } from '../components/voice/VoiceStudioPanels';

const EVENTS = ['voice-studio:changed'];
const NO_EVENTS = [];

export default function VoiceStudio() {
  const { profileId } = useParams();
  const navigate = useNavigate();
  const [containerRef, containerWidth] = useContainerWidth();
  const [libraryOpen, setLibraryOpen] = useState(false);
  const compactLibrary = Boolean(profileId) && containerWidth < 760;
  const [params, setParams] = useSearchParams();
  const universeId = params.get('universeId') || '';
  const characterId = params.get('characterId') || '';
  const context = params.toString() ? `?${params}` : '';
  const newVoiceParams = new URLSearchParams(params);
  newVoiceParams.delete('from');
  newVoiceParams.delete('design');
  const fetchPage = useCallback(({ cursor, signal }) => listStudioVoices({ cursor, limit: 30 }, { signal, silent: true }), []);
  const library = usePagedCollection(fetchPage);
  const engine = useSocketResource(async ({ reconcile, events }) => {
    if (events.length || (reconcile && library.loaded)) await library.reload();
    return getVoiceStudioStatus({ silent: true });
  }, { events: EVENTS });
  const detailId = profileId === 'new' ? params.get('from') : profileId;
  const detail = useSocketResource(async ({ signal }) => (await getStudioVoice(detailId, { signal, silent: true })).profile,
    { events: EVENTS, resourceKey: detailId, enabled: Boolean(detailId) });
  const designId = profileId === 'new' && !detailId ? params.get('design') : null;
  const design = useSocketResource(({ signal }) => getVoiceDesign(designId, { signal, silent: true }),
    { events: NO_EVENTS, resourceKey: designId, enabled: Boolean(designId) });
  const sourceDesign = design.data?.id === designId ? design.data : null;
  const universes = useSocketResource(() => listUniverseNames({ silent: true }), { events: NO_EVENTS });
  const universe = useSocketResource(() => getUniverse(universeId, { silent: true }),
    { events: NO_EVENTS, resourceKey: universeId, enabled: Boolean(universeId) });
  const character = universe.data?.characters?.find(item => item.id === characterId);
  const variation = profileId === 'new' ? detail.data : null;
  const selected = profileId !== 'new' ? detail.data : null;
  const putProfile = () => library.reload();
  const pickVoice = () => {
    setLibraryOpen(false);
    containerRef.current?.scrollTo({ top: 0 });
  };
  const libraryPane = <VoiceLibraryPanel library={library} profileId={profileId} context={context} onPick={pickVoice} />;
  const changeTarget = (key, value) => {
    const next = new URLSearchParams(params);
    if (value) next.set(key, value); else next.delete(key);
    if (key === 'universeId') next.delete('characterId');
    setParams(next);
  };
  return (
    <div className="flex h-full min-h-0 flex-col">
      <PageHeader
        icon={AudioLines}
        title="Voice Studio"
        subtitle="Create voices once, audition them, and cast characters across your universes and stories."
        actions={<Link to={`/voices/new?${newVoiceParams}`} className={buttonClass}><Plus size={16} /> Create voice</Link>}
      />
      <div ref={containerRef} className="@container min-w-0 flex-1 min-h-0 overflow-auto p-4">
        <div className="flex flex-col gap-4">
          {engine.error && <p role="alert" className="text-port-error">{engine.error.message} <button onClick={engine.refetch} className="underline">Retry</button></p>}
          <div className="order-first grid grid-cols-1 @[760px]:order-last @[760px]:grid-cols-[minmax(15rem,1fr)_minmax(0,2fr)] gap-4">
            {!profileId && libraryPane}
            <VoiceWorkspace {...{ compactLibrary, libraryOpen, profileId, detailId, detail, designId, design, newVoiceParams,
              universeId, universe, sourceDesign, characterId, variation, character, status: engine.data, selected, params,
              library, putProfile }} openLibrary={() => setLibraryOpen(true)} onCreated={profile => {
                putProfile(profile);
                navigate(`/voices/${profile.id}${context}`);
              }} />
            {profileId && !compactLibrary && libraryPane}
          </div>
          <VoiceEnginePanel engine={engine} />
          <VoiceCharacterTarget {...{ universeId, characterId, universes, universe, character, changeTarget }} />
        </div>
      </div>
      <Drawer open={compactLibrary && libraryOpen} onClose={() => setLibraryOpen(false)} title="Choose voice" closeLabel="Close voice library">
        {libraryPane}
      </Drawer>
    </div>
  );
}
