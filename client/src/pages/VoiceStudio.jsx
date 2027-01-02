import { useCallback, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from '../lib/router/index.js';
import PageHeader from '../components/PageHeader';
import { AudioLines } from '../components/icons';
import VoiceSampleStudio from '../components/voice/studio/VoiceSampleStudio';
import { usePagedCollection } from '../hooks/usePagedCollection';
import { useSocketResource } from '../hooks/useSocketResource';
import { useVoiceStudioStatus } from '../hooks/useVoiceStudioStatus';
import { listUniverseNames, getUniverse } from '../services/apiUniverseBuilder';
import { listStudioVoices, getStudioVoice } from '../services/apiVoice';
import { getVoiceDesign } from '../services/apiCatalog';
import {
  VoiceLibraryPanel,
  VoiceProfilePanel,
  NewVoicePanel,
  VoiceEnginePanel,
  VoiceCharacterTarget,
} from '../components/voice/VoiceStudioPanels';

const EVENTS = ['voice-studio:changed'];
const NO_EVENTS = [];

export default function VoiceStudio() {
  const { profileId } = useParams();
  const navigate = useNavigate();
  const [session, setSession] = useState(0);
  const [focusEditorTick, setFocusEditorTick] = useState(0);
  const [params, setParams] = useSearchParams();
  const universeId = params.get('universeId') || '';
  const characterId = params.get('characterId') || '';
  const newVoiceParams = new URLSearchParams(params);
  newVoiceParams.delete('from');
  newVoiceParams.delete('design');
  for (const key of ['base', 'recipe', 'output']) newVoiceParams.delete(key);
  const context = newVoiceParams.size ? `?${newVoiceParams}` : '';
  const base = !profileId && params.get('base');
  const recipe = !profileId && params.get('recipe');
  const fetchPage = useCallback(({ cursor, signal }) => listStudioVoices({ cursor, limit: 30 }, { signal, silent: true }), []);
  const library = usePagedCollection(fetchPage);
  const engine = useVoiceStudioStatus({
    onFetch: async ({ reconcile, events }) => {
      if (events.length || (reconcile && library.loaded)) await library.reload();
    },
  });
  const detailId = profileId === 'new' ? params.get('from') : profileId || base || recipe;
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
  const selected = profileId && profileId !== 'new' ? detail.data : null;
  const sampleProfile = selected?.sample ? selected : null;
  const putProfile = () => library.reload();
  const pickVoice = () => setFocusEditorTick(tick => tick + 1);
  const libraryPane = <VoiceLibraryPanel docked library={library} profileId={profileId} context={context} onPick={pickVoice} />;
  const changeTarget = (key, value) => {
    const next = new URLSearchParams(params);
    if (value) next.set(key, value); else next.delete(key);
    if (key === 'universeId') next.delete('characterId');
    setParams(next);
  };
  const casting = <>
    {engine.error && <p role="alert" className="text-port-error">{engine.error.message} <button onClick={engine.refetch} className="underline">Retry</button></p>}
    <VoiceEnginePanel engine={engine} />
    <VoiceCharacterTarget {...{ universeId, characterId, universes, universe, character, changeTarget }} />
  </>;
  const onCreated = profile => {
    putProfile();
    navigate(`/voices/${profile.id}${context}`);
  };

  const output = recipe && detail.data?.sample?.outputs?.find(item => item.id === params.get('output'));
  const sampleReference = base ? detail.data : sampleProfile;

  let mode = 'sample';
  let workspaceContent = null;

  if (profileId === 'new') {
    mode = 'design';
    if (detailId && detail.error) {
      workspaceContent = <p role="alert">Voice not found or unavailable. Select another voice from the library.</p>;
    } else if (detailId && detail.loading) {
      workspaceContent = <p role="status">Loading voice…</p>;
    } else {
      workspaceContent = (
        <NewVoicePanel
          designId={designId}
          design={design}
          newVoiceParams={newVoiceParams}
          universeId={universeId}
          universe={universe}
          sourceDesign={sourceDesign}
          characterId={characterId}
          variation={variation}
          character={character}
          status={engine.data}
          onCreated={onCreated}
        />
      );
    }
  } else if (!profileId) {
    if (detailId && detail.loading) {
      mode = 'loading';
      workspaceContent = <p role="status">Opening voice…</p>;
    } else if (detailId && (!detail.data || (recipe && !output) || (base && detail.data?.engine !== 'auk'))) {
      mode = 'error';
      workspaceContent = (
        <p role="alert">
          This sample is unavailable. <button type="button" className="underline" onClick={detail.refetch}>Retry</button>
          {' '}<Link className="underline" to={`/voices${context}`}>Open Voice Studio</Link>
        </p>
      );
    }
  } else if (sampleProfile) {
    mode = 'sample';
  } else if (detail.error) {
    mode = 'error';
    workspaceContent = <p role="alert">Voice not found or unavailable. Select another voice from the library.</p>;
  } else if (detail.loading) {
    mode = 'loading';
    workspaceContent = <p role="status">Loading voice…</p>;
  } else if (selected && !selected.sample) {
    mode = 'profile';
    workspaceContent = (
      <VoiceProfilePanel
        key={selected.id}
        selected={selected}
        params={params}
        universeId={universeId}
        characterId={characterId}
        character={character}
        putProfile={putProfile}
        onProfileChanged={profile => { detail.updateData(profile); putProfile(); }}
      />
    );
  } else if (!selected && !library.loading && !library.error) {
    mode = 'error';
    workspaceContent = <p role="alert">Voice not found. Select another voice from the library.</p>;
  }

  const sessionKey = mode === 'sample'
    ? `sample:${sampleProfile?.id ?? ''}:${sampleReference?.id ?? ''}:${output?.id ?? ''}:${session}`
    : `inactive:${profileId ?? ''}:${session}`;

  return (
    <VoiceSampleStudio
      renderHeader={actions => <PageHeader icon={AudioLines} title="Voice Studio" compact actions={actions} />}
      mode={mode}
      workspaceContent={workspaceContent}
      profile={sampleProfile}
      profileId={profileId}
      reference={mode === 'sample' ? sampleReference : null}
      recipe={mode === 'sample' ? output : null}
      generator={mode === 'sample' ? detail.data?.sample?.generator : null}
      sessionKey={sessionKey}
      focusEditorTick={focusEditorTick}
      refresh={mode === 'sample' && detailId && detail.error ? detail.refetch : null}
      params={newVoiceParams}
      context={context}
      library={libraryPane}
      cast={<div className="min-w-0 space-y-2">{casting}</div>}
      status={engine.data}
      onCreated={onCreated}
      onChanged={profile => { detail.updateData(profile); putProfile(); }}
      reset={() => setSession(value => value + 1)}
      onDeleted={() => { putProfile(); navigate(`/voices${context}`); }}
    />
  );
}
