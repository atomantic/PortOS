import { useState } from 'react';
import { Link, useNavigate, useParams } from '../lib/router/index.js';
import { AudioLines, Plus } from '../components/icons';
import PageHeader from '../components/PageHeader';
import RouteTabsHeader from '../components/ui/RouteTabsHeader';
import TabbedSectionOutlet from '../components/TabbedSectionOutlet';
import { CATALOG_NAV_TABS } from '../lib/creativeLibraries';
import { useSocketResource } from '../hooks/useSocketResource';
import { getVoiceDesign } from '../services/apiCatalog';
import VoiceDesignList, { voiceDesignButton } from '../components/catalog/VoiceDesignList';
import VoiceDesignEditor from '../components/catalog/VoiceDesignEditor';

const base = '/catalog/voices';
const EVENTS = ['voice-designs:changed'];

export default function CatalogVoices() {
  const { designId } = useParams();
  const navigate = useNavigate();
  const [listChange, setListChange] = useState(null);
  const isNew = designId === 'new';
  const item = useSocketResource(({ signal }) => getVoiceDesign(designId, { silent: true, signal }),
    { events: EVENTS, enabled: Boolean(designId && !isNew), resourceKey: designId,
      matchesEvent: event => event.id === designId });
  const selected = item.data?.id === designId ? item.data : null;
  return <div className="flex h-full min-h-0 flex-col">
    <PageHeader icon={AudioLines} title="Voices" subtitle="Save voice direction you can reuse in cast, auditions and music prompts."
      actions={<Link to={`${base}/new`} className={voiceDesignButton}><Plus size={16} aria-hidden="true" /> New voice</Link>} />
    <RouteTabsHeader tabs={CATALOG_NAV_TABS} activeTab="voices" ariaLabel="Catalog sections" />
    <div className="@container min-h-0 flex-1 overflow-auto p-4">
      <TabbedSectionOutlet label="Voices" resetKey={designId || 'voices'}>
      <div className="mx-auto grid max-w-6xl gap-4 @[760px]:grid-cols-[minmax(15rem,1fr)_minmax(0,2fr)] items-start">
        <aside className={`min-w-0 rounded-lg border border-port-border p-3 ${designId ? 'order-2 @[760px]:order-0' : ''}`}>
          <VoiceDesignList change={listChange} renderRow={row => <Link to={`${base}/${encodeURIComponent(row.id)}`}
            aria-current={row.id === designId ? 'page' : undefined}
            className={`block rounded border p-3 break-words ${row.id === designId ? 'border-port-accent' : 'border-port-border hover:border-port-accent'}`}>
            <strong className="block text-sm">{row.label}</strong>
            <span className="line-clamp-2 text-xs text-port-text-muted">{row.description}</span>
          </Link>} />
        </aside>
        {isNew || selected ? <VoiceDesignEditor key={designId} item={selected} onReload={item.refetch} onSaved={saved => {
          if (saved.id === designId) item.updateData(saved);
          else navigate(`${base}/${encodeURIComponent(saved.id)}`, { replace: true });
          setListChange({ saved });
        }} onDeleted={() => { setListChange({ removedId: designId }); navigate(base, { replace: true }); }} />
          : designId ? (item.error
            ? <div role="alert" className="space-y-2"><p>Could not open this voice design. It may have been removed.</p>
                <button type="button" onClick={item.refetch} className={voiceDesignButton}>Retry</button></div>
            : <p role="status">Loading voice design…</p>)
            : <p className="text-sm text-port-text-muted">Choose a saved voice or start a new design. Nothing is sent to a provider until you ask for a draft.</p>}
      </div>
      </TabbedSectionOutlet>
    </div>
  </div>;
}
