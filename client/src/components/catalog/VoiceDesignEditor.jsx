import LimitedTextarea, { isTextOverLimit } from '../ui/LimitedTextarea.jsx';
import { useState } from 'react';
import { Link } from '../../lib/router/index.js';
import { copyToClipboard } from '../../lib/clipboard';
import useAsyncAction from '../../hooks/useAsyncAction';
import useMounted from '../../hooks/useMounted';
import { draftVoiceDesign, saveVoiceDesign, deleteVoiceDesign } from '../../services/apiVoiceDesigns';
import MusicVideoLlmPicker from '../musicVideo/MusicVideoLlmPicker';
import SentPromptPanel from '../media/SentPromptPanel';
import InlineConfirmRow from '../ui/InlineConfirmRow';
import { voiceDesignButton, voiceDesignField } from './VoiceDesignList';
import { VOICE_DESIGN_BRIEF_MAX, VOICE_DESIGN_DESCRIPTION_MAX, VOICE_DESIGN_LABEL_MAX } from '../../../../server/lib/catalog/voiceDesign.js';

const EMPTY_DESIGN = { label: '', brief: '', description: '' };

export default function VoiceDesignEditor({ item, onSaved, onDeleted, onReload }) {
  const mounted = useMounted();
  const [edit, setEdit] = useState(null);
  const base = edit?.base ?? item ?? EMPTY_DESIGN;
  const { label, brief, description } = edit?.values ?? base;
  const setField = (field, value) => setEdit(previous => {
    const previousBase = previous?.base ?? item ?? EMPTY_DESIGN;
    const values = { ...(previous?.values ?? previousBase), [field]: value };
    const changed = Object.keys(EMPTY_DESIGN).some(key => values[key] !== previousBase[key]);
    return changed ? { base: previousBase, values } : null;
  });
  const [conflictRevision, setConflictRevision] = useState(null);
  const [draftOpen, setDraftOpen] = useState(!item);
  const [feedback, setFeedback] = useState('');
  const [pick, setPick] = useState({ providerId: '', model: '', effort: '' });
  const [receipt, setReceipt] = useState(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [draft, drafting] = useAsyncAction(async () => {
    const result = await draftVoiceDesign({ brief, description, feedback, ...pick }, { silent: true });
    if (!mounted.current) return;
    setField('description', result.draft.description);
    setReceipt({ ...result, brief });
    setFeedback('');
  });
  const [save, saving] = useAsyncAction(async () => {
    let result;
    try {
      const payload = { label, brief, description, ...(item && { revision: base.revision }) };
      result = await saveVoiceDesign(item?.id, payload, { silent: true });
    } catch (error) {
      if (!mounted.current || error.code !== 'VOICE_DESIGN_CONFLICT') throw error;
      setConflictRevision(base.revision);
      onReload();
      throw error;
    }
    if (!mounted.current) return;
    setEdit(null);
    onSaved(result);
  }, { successMessage: 'Voice design saved' });
  const [remove, removing] = useAsyncAction(async () => {
    await deleteVoiceDesign(item.id, { silent: true });
    if (mounted.current) onDeleted();
  });
  const busy = drafting || saving || removing;
  const dirty = edit !== null;
  const newerVersion = item?.revision !== base.revision;
  const stale = dirty && (newerVersion || conflictRevision === base.revision);
  return <section aria-label="Voice design editor" className="min-w-0 rounded-lg border border-port-border bg-port-card p-4 space-y-4">
    <h2 className="font-semibold">{item ? 'Edit voice design' : 'New voice design'}</h2>
    <fieldset disabled={busy} className="min-w-0 space-y-3">
      <div><label htmlFor="voice-design-label" className="block text-sm">Name</label>
        <input id="voice-design-label" maxLength={VOICE_DESIGN_LABEL_MAX} value={label} onChange={e => setField('label', e.target.value)} className={voiceDesignField} /></div>
      <div><label htmlFor="voice-design-description" className="block text-sm">Voice direction</label>
        <LimitedTextarea id="voice-design-description" rows={5} limit={VOICE_DESIGN_DESCRIPTION_MAX} value={description}
          onChange={e => setField('description', e.target.value)} placeholder="Low, airy alto; warm chest resonance; clipped consonants; long pauses." className={voiceDesignField} /></div>
      <div className="flex flex-wrap gap-2">
        <button type="button" onClick={save} disabled={busy || stale || !dirty || !label.trim() || !description.trim() || isTextOverLimit(description, VOICE_DESIGN_DESCRIPTION_MAX)} className={`${voiceDesignButton} bg-port-accent/15`}>{saving ? 'Saving…' : 'Save voice design'}</button>
        <button type="button" onClick={() => copyToClipboard(description.trim(), 'Voice direction copied')}
          disabled={!description.trim()} className={voiceDesignButton}>Copy direction</button>
        {item && !dirty && <Link to={`/voices/new?design=${encodeURIComponent(item.id)}`} className={voiceDesignButton}>Audition in Voice Studio</Link>}
        {item && !confirmDelete && <button type="button" onClick={() => setConfirmDelete(true)} className={voiceDesignButton}>Delete…</button>}
      </div>
      {stale && <div role="alert" className="space-y-2 text-sm">
        <p>A newer saved revision is available. Your edits are still here.</p>
        {newerVersion
          ? <button type="button" className={voiceDesignButton} onClick={() => { setEdit(null); setConflictRevision(null); }}>
              Discard edits and load saved revision
            </button>
          : <button type="button" className={voiceDesignButton} onClick={onReload}>Retry loading saved revision</button>}
      </div>}
      {confirmDelete && <InlineConfirmRow question="Delete this design from the library? Existing cast directions and previews stay unchanged."
        onConfirm={remove} onCancel={() => setConfirmDelete(false)} confirmDisabled={busy} cancelDisabled={busy} />}
      <details open={draftOpen} onToggle={event => setDraftOpen(event.currentTarget.open)} className="rounded border border-port-border p-3">
        <summary className="cursor-pointer text-sm font-medium">Draft or refine with AI</summary>
        <div className="mt-3 space-y-3">
          <div><label htmlFor="voice-design-brief" className="block text-sm">Inspiration or brief</label>
            <LimitedTextarea id="voice-design-brief" rows={3} limit={VOICE_DESIGN_BRIEF_MAX} value={brief}
              onChange={e => setField('brief', e.target.value)} placeholder="Blend a smoky, close-miked storyteller with a playful, breathy folk singer." className={voiceDesignField} /></div>
          {description.trim() && <div><label htmlFor="voice-design-feedback" className="block text-sm">Refinement notes</label>
            <LimitedTextarea id="voice-design-feedback" rows={2} limit={VOICE_DESIGN_BRIEF_MAX} value={feedback} onChange={e => setFeedback(e.target.value)} className={voiceDesignField} /></div>}
          <p className="text-xs text-port-text-muted">Your brief, current direction and refinement notes go to the selected provider.</p>
          <MusicVideoLlmPicker idPrefix="voice-design" label="AI provider preset" value={pick} onChange={setPick} disabled={busy}
            emptyProviderOption="Choose a provider" fallbackName="No provider" hint={null} />
          <button type="button" onClick={draft} disabled={busy || !brief.trim() || !pick.providerId || [brief, feedback].some(text => isTextOverLimit(text, VOICE_DESIGN_BRIEF_MAX))} className={voiceDesignButton}>
            {drafting ? 'Drafting…' : description.trim() ? 'Refine direction' : 'Draft direction'}
          </button>
          {receipt && <SentPromptPanel prompt={receipt.brief} sentPrompt={receipt.sentPrompt} additions={receipt.promptAdditions} />}
        </div>
      </details>
    </fieldset>
  </section>;
}
