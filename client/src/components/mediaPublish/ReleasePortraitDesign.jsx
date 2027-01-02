import { useState } from 'react';
import { DEFAULT_PORTRAIT_BRIEF, PORTRAIT_BRIEF_MAX, portraitGeometry } from '../../../../server/lib/film/portraitDesign.js';
import { useSocketResource } from '../../hooks/useSocketResource.js';
import useProviderModels from '../../hooks/useProviderModels.js';
import { supportsImageReview } from '../../lib/providers/providerSelection.js';
import ProviderModelSelector from '../ProviderModelSelector.jsx';
import LimitedTextarea, { isTextOverLimit } from '../ui/LimitedTextarea.jsx';
import GalleryImagePicker from '../imageGen/GalleryImagePicker.jsx';
import GalleryVideoPicker from '../videoGen/GalleryVideoPicker.jsx';
import { attachReleaseNativeRender, getReleasePortraitDesign, startReleasePortraitDesign } from '../../services/apiImageVideo.js';

const events = ['media-publish:portrait-design-changed'];
const selectionPolicy = { provider: supportsImageReview };
const activeStatuses = ['preparing', 'designing', 'rendering', 'verifying'];
const statusLabels = { preparing: 'Preparing exact master…', designing: 'Agent designing the artwork…', rendering: 'Rendering the intact film and graphic bands…', verifying: 'Verifying frames, duration and original audio…', ready: 'Verified portrait ready for review', error: 'Portrait design stopped', stale: 'Earlier Film version' };

export default function ReleasePortraitDesign({ project, replaceProject }) {
  const [open, setOpen] = useState(false);
  const [brief, setBrief] = useState(DEFAULT_PORTRAIT_BRIEF);
  const [effort, setEffort] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState(null);
  const [artwork, setArtwork] = useState({ top: '', bottom: '' });
  const [artPicker, setArtPicker] = useState(null);
  const [authoredPicker, setAuthoredPicker] = useState(false);
  const [authored, setAuthored] = useState(null);
  const [authoredSha, setAuthoredSha] = useState('');
  const [authoredProfile, setAuthoredProfile] = useState('portos-standard');
  const eligible = Boolean(project.filmVersion?.canPublish && portraitGeometry(project.renderMedia || {}));
  const { data: status, error: readError, refetch } = useSocketResource(({ signal }) => getReleasePortraitDesign(project.id, { silent: true, signal }), {
    enabled: eligible, events, resourceKey: project.id, matchesEvent: payload => payload?.id === project.id,
  });
  const picker = useProviderModels({ filter: supportsImageReview, enabled: eligible && open, preselectDefaults: true, silent: true, withEffort: true });
  const busy = pending || activeStatuses.includes(status?.status);
  const ready = status?.status === 'ready' && status.sourceRenderHistoryId === project.renderHistoryId;
  const attached = ready && project.nativeRenders?.some(render => render.renderHistoryId === status.render.renderHistoryId);
  const inputValid = brief.trim() && !isTextOverLimit(brief, PORTRAIT_BRIEF_MAX);
  const request = async input => {
    setPending(true); setError(null);
    try {
      await startReleasePortraitDesign(project.id, { brief, ...input }, { headers: { 'x-portos-release-render': project.renderHistoryId }, silent: true });
      setOpen(false);
      await refetch();
    } catch (failure) { setError(failure.message); }
    finally { setPending(false); }
  };
  const attach = async () => {
    setPending(true); setError(null);
    try {
      replaceProject(await attachReleaseNativeRender(project.id, status.render, { headers: { 'x-portos-release-render': project.renderHistoryId }, silent: true }));
      await refetch();
    } catch (failure) { setError(failure.message); }
    finally { setPending(false); }
  };
  if (!eligible) return null;
  const geometry = portraitGeometry(project.renderMedia);
  return <div className="space-y-3 rounded border border-port-border bg-port-bg/40 p-3">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <div>
        <p className="font-medium">Designed portrait · 1080 × 1920</p>
        <p className="text-xs text-port-text-muted">Keep the exact finished film at full width ({geometry.pictureHeight}px tall), with separate top and bottom artwork and its original audio mix. No shot crop or blur filler.</p>
      </div>
      <button type="button" disabled={busy} className="port-btn port-btn-primary" onClick={() => setOpen(value => !value)} aria-expanded={open}>Design portrait with agent</button>
    </div>
    {open && <div className="space-y-2">
      <label className="block text-xs font-medium" htmlFor="portrait-design-brief">Design brief</label>
      <LimitedTextarea id="portrait-design-brief" value={brief} onChange={event => setBrief(event.target.value)} limit={PORTRAIT_BRIEF_MAX} rows={5}
        className="w-full rounded border border-port-border bg-port-bg p-2" disabled={busy} />
      <ProviderModelSelector providers={picker.providers} selectedProviderId={picker.selectedProviderId} selectedModel={picker.selectedModel} availableModels={picker.availableModels}
        onProviderChange={id => { picker.setSelectedProviderId(id); setEffort(''); }} onModelChange={picker.setSelectedModel} effort={effort} onEffortChange={setEffort}
        selectionPolicy={selectionPolicy} loading={picker.loading} error={picker.error} onRetry={picker.retry} disabled={busy} alwaysShowModel label="Design agent provider" />
      <p className="text-xs text-port-text-muted">The selected vision model sees representative frames and your brief, and designs static graphic bands. PortOS renders the intact master itself. Nothing is attached or published until you review it.</p>
      <button type="button" className="port-btn port-btn-primary" disabled={busy || !inputValid || !picker.selectedModel || !supportsImageReview(picker.providers.find(provider => provider.id === picker.selectedProviderId))}
        onClick={() => request({ providerId: picker.selectedProviderId, model: picker.selectedModel, ...(effort && { effort }) })}>Start design and render</button>
      <details className="space-y-2 rounded border border-port-border p-2">
        <summary className="cursor-pointer">Use separately designed artwork instead</summary>
        <p className="text-xs text-port-text-muted">Choose approved PNGs from your gallery at exactly 1080 × {geometry.top} (top) and 1080 × {geometry.bottom} (bottom). This does not invoke a model.</p>
        {['top', 'bottom'].map(side => <div key={side} className="flex flex-wrap items-center gap-2">
          <button type="button" className="port-btn port-btn-secondary" disabled={busy} onClick={() => setArtPicker(side)}>Choose {side} artwork</button><span>{artwork[side] || 'Not selected'}</span>
        </div>)}
        <button type="button" className="port-btn port-btn-secondary" disabled={busy || !inputValid || !artwork.top || !artwork.bottom} onClick={() => request({ artwork })}>Render reviewed artwork</button>
        <details className="space-y-2 rounded border border-port-border p-2">
          <summary className="cursor-pointer">Verify an already rendered portrait instead</summary>
          <p className="text-xs text-port-text-muted">Choose the exact uploaded MP4 and its original file SHA-256, plus the approved artwork above. PortOS builds a disposable trusted replay and checks every decoded frame, source timing, and audio. It stores only the selected original bytes if all checks pass.</p>
          <button type="button" className="port-btn port-btn-secondary" disabled={busy} onClick={() => setAuthoredPicker(true)}>Choose authored MP4</button>
          <p className="text-xs break-all">{authored?.filename || 'No MP4 selected'}</p>
          <label className="block text-xs">Original MP4 SHA-256
            <input type="text" spellCheck={false} maxLength={64} className="w-full rounded border border-port-border bg-port-bg p-2 font-mono" value={authoredSha} onChange={event => setAuthoredSha(event.target.value)} disabled={busy} />
          </label>
          <label className="block text-xs">Trusted replay encoder
            <select className="w-full rounded border border-port-border bg-port-bg p-2" value={authoredProfile} onChange={event => setAuthoredProfile(event.target.value)} disabled={busy}>
              <option value="portos-standard">PortOS standard H.264</option>
              <option value="h264-fast-crf17-6threads">H.264 fast · CRF 17 · six threads</option>
            </select>
          </label>
          <button type="button" className="port-btn port-btn-secondary" disabled={busy || !inputValid || !artwork.top || !artwork.bottom || !/^upload-[a-zA-Z0-9_-]+$/.test(authored?.id || '') || !authored?.filename?.endsWith('.mp4') || !/^[a-f0-9]{64}$/i.test(authoredSha)}
            onClick={() => request({ artwork, importedVideo: { videoHistoryId: authored.id, sha256: authoredSha.toLowerCase(), profile: authoredProfile } })}>Verify exact authored portrait</button>
        </details>
      </details>
      <GalleryVideoPicker open={authoredPicker} onClose={() => setAuthoredPicker(false)} allowUpload uploadToGallery accept="video/mp4,.mp4" onSelect={item => { setAuthored(item); setAuthoredPicker(false); }} />
      <GalleryImagePicker open={!!artPicker} onClose={() => setArtPicker(null)} allowUpload onSelect={item => {
        if (item?.filename && artPicker) setArtwork(previous => ({ ...previous, [artPicker]: item.filename }));
        setArtPicker(null);
      }} />
    </div>}
    {status && <div className="space-y-1" aria-live="polite">
      <p role="status" className="font-medium">{statusLabels[status.status] || status.status}</p>
      {status.providerId && <p className="text-xs text-port-text-muted">{status.providerId} · {status.model}{status.effort ? ` · ${status.effort}` : ''}</p>}
      {status.error && <p role="alert" className="text-port-warning">{status.error}</p>}
      {ready && <>
        <video controls playsInline preload="metadata" aria-label="Designed portrait preview" className="max-h-80 w-full rounded object-contain bg-port-bg" src={`/data/videos/${encodeURIComponent(status.render.source.filename)}`} />
        {status.authoredProof && <p className="text-xs text-port-success">Original MP4 bytes verified · {status.authoredProof.frames} decoded frames match the trusted replay · max timestamp drift {(status.authoredProof.maxPresentationDriftSec * 1000).toFixed(3)} ms.</p>}
        {status.plan?.rationale && <p className="text-xs text-port-text-muted">{status.plan.rationale}</p>}
        {attached ? <p className="text-port-success">Attached to this release</p> : <button type="button" className="port-btn port-btn-primary" disabled={busy} onClick={attach}>Attach reviewed portrait to release</button>}
      </>}
    </div>}
    {(error || readError) && <p role="alert" className="text-port-warning">{error || readError.message}</p>}
  </div>;
}
