import { useState } from 'react';
import Modal from '../ui/Modal';
import ModelInputPreview from '../media/ModelInputPreview';
import { useAsyncAction } from '../../hooks/useAsyncAction';
import { useModelInputPreview } from '../../hooks/useModelInputPreview';
import { previewImagePrompt } from '../../services/apiImageVideo.js';
import { buildFableLoomImageRequest } from './sceneMediaRequests';
import { fieldClass, labelClass } from './fieldStyles';

export default function LoomImageComposer({
  loom, episode, node, universe, series, backend, provider, onRender, onClose, disabled = false, disabledReason = '',
}) {
  const [prompt, setPrompt] = useState(node.imagePrompt || node.prose || '');
  const request = buildFableLoomImageRequest({ loom, episodeId: episode.id, node: { ...node, imagePrompt: prompt }, backend });
  const preview = useModelInputPreview(previewImagePrompt, request, {
    revision: JSON.stringify([loom, episode, universe, series]),
  });
  const [render, rendering] = useAsyncAction(async () => {
    // Unchanged prose stays prose: a copy saved as the image prompt would miss its later edits.
    const imagePrompt = !node.imagePrompt && prompt === node.prose ? node.imagePrompt : prompt;
    const result = await onRender({ ...node, imagePrompt }, request);
    if (result) onClose();
  });
  return (
    <Modal open onClose={onClose} size="lg" ariaLabel="Render scene image" panelClassName="bg-port-card border border-port-border rounded-xl shadow-2xl">
      <div className="space-y-4 p-4">
        <div>
          <h2 className="text-lg font-semibold">Render scene image</h2>
          <p className="text-xs text-port-text-muted">Renders on {provider}</p>
        </div>
        <label htmlFor="loom-image-composer-prompt" className={labelClass}>Scene image prompt</label>
        <textarea id="loom-image-composer-prompt" className={fieldClass} rows={4}
          value={prompt} onChange={event => setPrompt(event.target.value)} disabled={rendering} />
        <ModelInputPreview preview={preview} prompt={prompt} />
        {!preview.preview && !preview.error && <p role="status" className="text-xs text-port-text-muted">Preparing model input…</p>}
        {disabledReason && <p className="text-xs text-port-warning">{disabledReason}</p>}
        <div className="flex justify-end gap-2">
          <button type="button" onClick={onClose} className="rounded border border-port-border px-3 py-2 text-sm">Cancel</button>
          <button type="button" onClick={render}
            disabled={disabled || rendering || !prompt.trim() || !preview.preview || !!preview.error}
            className="port-btn port-btn-primary">
            {rendering ? 'Starting render…' : 'Render'}
          </button>
        </div>
      </div>
    </Modal>
  );
}
