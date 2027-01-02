// Shared controls for a reusable speaker, a saved acting direction and one take's variation.
import { useId, useState } from 'react';
import { voiceInstructions } from '../../../../../server/lib/voice/performance.js';
import { VOICE_DESIGN_DESCRIPTION_MAX, VOICE_DESIGN_LABEL_MAX } from '../../../../../server/lib/catalog/voiceDesign.js';
import { usePagedCollection } from '../../../hooks/usePagedCollection';
import { useSocketEvent } from '../../../hooks/useSocketEvent';
import useAsyncAction from '../../../hooks/useAsyncAction';
import { Link } from '../../../lib/router';
import { listStudioVoices } from '../../../services/apiVoice';
import { listVoiceDesigns, saveVoiceDesign } from '../../../services/apiCatalog';
import LimitedTextarea from '../../ui/LimitedTextarea';
import InfiniteScrollFooter from '../../ui/InfiniteScrollFooter';

const field = 'block min-w-0 w-full rounded border border-port-border bg-port-bg px-2 py-1.5 text-sm text-port-text';
const button = 'port-studio-btn';
const voices = ({ cursor, signal }) => listStudioVoices({ cursor }, { signal, silent: true });
const directions = ({ cursor, signal }) => listVoiceDesigns({ q: '', cursor }, { signal, silent: true });

export function validatePerformanceRequest({ engine, instructions = '', direction, seed, referenceId, rightsConfirmed, text }) {
  const reference = engine === 'zonos-small' && referenceId;
  const fieldBlockers = {};
  if (reference && !rightsConfirmed) {
    fieldBlockers.rights = 'Confirm permission to use the selected speaker reference.';
  }
  if (!reference && !voiceInstructions({ instructions, direction }).trim()) {
    fieldBlockers.direction = engine === 'zonos-small'
      ? 'Enter voice or acting direction, or choose a confirmed speaker reference.'
      : 'Enter voice or acting direction.';
  }
  if ((instructions?.length ?? 0) > 2000) {
    fieldBlockers.instructionsLength = 'Keep voice direction within 2,000 characters.';
  }
  if ((direction?.length ?? 0) > 2000) {
    fieldBlockers.directionLength = 'Keep acting direction within 2,000 characters.';
  }
  const seedEmpty = seed === '' || seed === null || seed === undefined || (typeof seed === 'string' && !seed.trim());
  const seedNumber = Number(seed);
  if (seedEmpty || !Number.isInteger(seedNumber) || seedNumber < 0 || seedNumber > 2147483647) {
    fieldBlockers.seed = 'Enter a whole-number seed from 0 to 2147483647.';
  }
  const blockers = Object.values(fieldBlockers);
  if (blockers.length) return { request: null, blockers, fieldBlockers };
  return {
    request: {
      engine,
      instructions,
      seed: seedNumber,
      text,
      ...(direction && { direction }),
      ...(reference && { referenceId, rightsConfirmed: true }),
    },
    blockers,
    fieldBlockers,
  };
}

export function performanceRequest(draft) {
  return validatePerformanceRequest(draft).request;
}

function More({ page }) {
  return (page.error || page.hasMore) && <InfiniteScrollFooter hasMore={page.hasMore} loading={page.loading} error={page.error}
    onLoadMore={page.loadMore} autoLoad={false} label="Load more" />;
}

function References({ draft, patch, rightsHint }) {
  const page = usePagedCollection(voices);
  useSocketEvent('voice-studio:changed', page.replaceFirst, { reconcile: page.replaceFirst });
  const options = page.items.filter(item => item.canReference);
  const current = draft.referenceId || '';
  return <>
    <label className="block">Speaker reference
      <select className={field} value={current} onChange={e => patch({ referenceId: e.target.value, rightsConfirmed: false })}>
        <option value="">Design from description</option>
        {current && !options.some(item => item.id === current) && <option value={current}>Saved reference · check availability</option>}
        {options.map(item => <option key={item.id} value={item.id}>{item.label || item.voiceId}</option>)}
      </select>
    </label>
    <More page={page} />
    {current && <label className="flex items-start gap-2"><input type="checkbox" checked={!!draft.rightsConfirmed}
      onChange={e => patch({ rightsConfirmed: e.target.checked })} />I have permission to use this voice. Use the original recording, at least one second long.</label>}
    {rightsHint && <p role="status" className="text-port-warning">{rightsHint}</p>}
  </>;
}

function Presets({ direction, patch }) {
  const [name, setName] = useState('');
  const [saved, setSaved] = useState('');
  const page = usePagedCollection(directions);
  useSocketEvent('voice-designs:changed', page.replaceFirst, { reconcile: page.replaceFirst });
  const [save, saving] = useAsyncAction(async () => {
    await saveVoiceDesign(null, { label: name, description: direction }, { silent: true });
    setSaved(name);
    setName('');
    await page.replaceFirst();
  });
  return <div className="space-y-1">
    <label className="block">Load performance
      <select className={field} value="" onChange={e => {
        const item = page.items.find(entry => entry.id === e.target.value);
        if (item) patch({ direction: item.description });
      }}>
        <option value="">Choose a saved direction…</option>
        {page.items.map(item => <option key={item.id} value={item.id}>{item.label}</option>)}
      </select>
    </label>
    <More page={page} />
    <div className="flex flex-wrap items-end gap-1">
      <label className="min-w-0 flex-1">Preset name<input className={field} disabled={saving} maxLength={VOICE_DESIGN_LABEL_MAX} value={name} onChange={e => setName(e.target.value)} /></label>
      <button type="button" className={button} disabled={saving || !name.trim() || !direction.trim() || direction.length > VOICE_DESIGN_DESCRIPTION_MAX}
        onClick={save}>Save direction</button>
    </div>
    {saved && <p role="status">Saved {saved} to Catalog.</p>}
    {direction.length > VOICE_DESIGN_DESCRIPTION_MAX && <p role="status">Shorten this direction to save it in Catalog.</p>}
    <Link to="/catalog/voices" className="underline">Manage directions</Link>
  </div>;
}

export default function VoiceDirection({ draft, patch }) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const { fieldBlockers } = validatePerformanceRequest(draft);
  return <div className="min-w-0 space-y-2">
    {draft.engine === 'zonos-small' && <References draft={draft} patch={patch} rightsHint={fieldBlockers.rights} />}
    <div><label htmlFor={id}>Voice direction</label>
      <LimitedTextarea id={id} className={field} rows={2} limit={2000} value={draft.instructions}
        placeholder="Low alto, gentle rasp, close microphone, quiet studio…" onChange={e => patch({ instructions: e.target.value })} />
      {fieldBlockers.instructionsLength && <p role="status" className="text-port-error">{fieldBlockers.instructionsLength}</p>}
    </div>
    <div><label htmlFor={id + '-acting'}>Acting direction</label>
      <LimitedTextarea id={id + '-acting'} className={field} rows={3} limit={2000} value={draft.direction || ''}
        placeholder="You rehearsed an angry speech. Now that he’s here, you can barely whisper." onChange={e => patch({ direction: e.target.value })} />
      {fieldBlockers.directionLength && <p role="status" className="text-port-error">{fieldBlockers.directionLength}</p>}
      {fieldBlockers.direction && <p role="status" className="text-port-warning">{fieldBlockers.direction}</p>}
    </div>
    <div className="space-y-1">
      <div className="flex flex-wrap items-end gap-2">
        <label className="min-w-0">Variation seed<input className={field} type="number" min="0" max="2147483647" required
          aria-invalid={Boolean(fieldBlockers.seed)} value={draft.seed} onChange={e => patch({ seed: e.target.value })} /></label>
        <button type="button" className={button} onClick={() => patch({ seed: (Number(draft.seed) + 1) % 2147483648 })}>Vary</button>
        <button type="button" className={button} aria-expanded={open} onClick={() => setOpen(!open)}>Performance presets</button>
      </div>
      {fieldBlockers.seed && <p role="status" className="text-port-warning">{fieldBlockers.seed}</p>}
    </div>
    {open && <Presets direction={draft.direction || ''} patch={patch} />}
    <details><summary>Exact direction</summary><p className="whitespace-pre-wrap break-words">{voiceInstructions(draft) || 'Reference only'}</p></details>
  </div>;
}
