import { Suspense, useId, useState } from 'react';
import { CREDITS_OUTRO_BG_IMAGE_PATTERN, creditsOutroSeconds, normalizeCreditsOutro } from '../../../../server/lib/musicVideo/musicVideoCreditsOutro.js';
import { frameSize } from '../../../../server/lib/film/filmFrame.js';
import { lazyWithReload } from '../../lib/lazyWithReload.js';
import Drawer from '../Drawer.jsx';
import { CreditsCardFields, CreditsCardLength } from '../musicVideo/CreditsOutroPanel.jsx';
import CreditsOutroCanvas from '../musicVideo/CreditsOutroCanvas.jsx';
import FormAlert from '../ui/FormAlert';

const GalleryImagePicker = lazyWithReload(() => import('../imageGen/GalleryImagePicker.jsx'));

export default function FilmCreditsEditor({ shot, title, project, frame, onClose, onSave, blocked }) {
  const prefix = useId();
  const id = name => `${prefix}-${name}`;
  const [credits, setCredits] = useState(() => normalizeCreditsOutro(shot?.creditsCard?.credits ?? {
    title, enabled: true, layout: 'grid', showPerformer: false, quoteTitle: false,
  }));
  const [artworkImageId, setArtwork] = useState(shot?.creditsCard?.artworkImageId ?? null);
  const [custom, setCustom] = useState(Boolean(artworkImageId));
  const [picking, setPicking] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const commit = patch => setCredits(previous => normalizeCreditsOutro({ ...previous, ...patch }));
  const { width, height } = frameSize({ ...frame, height: 720 });
  const save = async () => {
    setError('');
    setSaving(true);
    try {
      await onSave({ credits, artworkImageId: custom ? artworkImageId : null });
      onClose();
    } catch (err) {
      setError(err.message);
    } finally {
      setSaving(false);
    }
  };
  return (
    <Drawer open title={shot ? 'Edit credits card' : 'Add credits card'} size="lg"
      onClose={() => { if (!saving) onClose(); }} closeOnBackdrop={!saving} closeOnEsc={!saving}
      footer={
        <div className="flex justify-end gap-2">
          <button type="button" className="port-studio-btn" disabled={saving} onClick={onClose}>Cancel</button>
          <button type="button" className="port-studio-btn port-studio-btn-primary"
            aria-describedby={error ? id('error') : undefined}
            disabled={saving || Boolean(blocked) || (custom ? !artworkImageId : !creditsOutroSeconds(credits))}
            onClick={save}>{saving ? 'Saving credits…' : 'Save credits'}</button>
        </div>
      }>
      <fieldset className="min-w-0 space-y-3" disabled={saving}>
        <label className="inline-flex min-h-11 items-center gap-2 text-sm">
          <input type="checkbox" checked={custom} onChange={event => setCustom(event.target.checked)} />
          Use finished artwork
        </label>
        {(!custom || artworkImageId) && (
          <figure className="relative mx-auto w-full max-w-lg overflow-hidden rounded border border-port-border bg-black" style={{ aspectRatio: width / height }}>
            {custom
              ? <img className="h-full w-full object-contain" src={`/data/images/${encodeURIComponent(artworkImageId)}`} alt="Credits artwork" />
              : <CreditsOutroCanvas key={`${width}:${height}`} credits={credits} t={credits.durationSec / 2}
                  durationSec={credits.durationSec} width={width} height={height} />}
          </figure>
        )}
        {custom ? (
          <div className="flex flex-wrap items-end gap-3">
            <button type="button" className="port-studio-btn" onClick={() => setPicking(true)}>
              {artworkImageId ? 'Change artwork' : 'Choose or upload artwork'}
            </button>
            <CreditsCardLength id={id('length')} value={credits.durationSec} onChange={durationSec => commit({ durationSec })} />
          </div>
        ) : <CreditsCardFields project={project} credits={credits} id={id} commit={commit} film />}
        {picking && <Suspense fallback={<p role="status">Loading gallery…</p>}>
          <GalleryImagePicker open allowUpload onClose={() => setPicking(false)} onSelect={({ filename }) => {
            if (!CREDITS_OUTRO_BG_IMAGE_PATTERN.test(filename)) {
              setError('Choose a PNG, JPEG or WebP image.');
              return;
            }
            setError('');
            setArtwork(filename);
          }} />
        </Suspense>}
        {blocked && <p className="text-xs text-port-text-muted">{blocked}</p>}
        {error && <FormAlert id={id('error')}>{error}</FormAlert>}
      </fieldset>
    </Drawer>
  );
}
