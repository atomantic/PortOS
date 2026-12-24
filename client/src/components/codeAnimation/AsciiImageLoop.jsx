import { useState } from 'react';
import { Link } from '../../lib/router/index.js';
import { useAsyncAction } from '../../hooks/useAsyncAction.js';
import { useSseProgress } from '../../hooks/useSseProgress.js';
import { JSON_UPLOAD_MAX_FILE_SIZE, UPLOAD_IMAGE_ACCEPT, validateImageFile } from '../../lib/fileUpload.js';
import { uploadFile } from '../../services/apiMedia.js';
import { renderAsciiImageLoop } from '../../services/apiCodeAnimation.js';
import { buttonPrimary, fileInputClass, inputClass, labelClass } from './codeAnimationFields.js';
import JobProgress from '../ui/JobProgress.jsx';

export default function AsciiImageLoop({ references }) {
  const [uploaded, setUploaded] = useState(null);
  const [filename, setFilename] = useState('');
  const [jobId, setJobId] = useState(null);
  const eventUrl = jobId ? `/api/html-composition/${encodeURIComponent(jobId)}/events` : null;
  const { latest, closed } = useSseProgress(eventUrl, { enabled: !!eventUrl, maxFrames: 0 });
  const video = latest?.type === 'complete' ? latest.result : null;
  const busy = Boolean(jobId && !closed);
  const choices = uploaded ? [uploaded, ...references.filter(ref => ref.filename !== uploaded.filename)] : references;
  const selected = choices.find(choice => choice.filename === filename);
  const [upload, uploading] = useAsyncAction(async (file) => {
    const error = validateImageFile(file, JSON_UPLOAD_MAX_FILE_SIZE);
    if (error) throw new Error(error);
    const saved = await uploadFile(file, file.name, { silent: true });
    setUploaded({ filename: saved.filename, label: file.name });
    setFilename(saved.filename);
  }, { errorMessage: 'Image upload failed' });
  const [render, starting] = useAsyncAction(async () => {
    const response = await renderAsciiImageLoop(selected.filename, { silent: true });
    setJobId(response.jobId);
  }, { errorMessage: 'Could not queue the ASCII loop' });
  const locked = uploading || starting || busy;

  return (
    <section className="space-y-3 rounded-xl border border-port-border bg-port-card p-4" aria-labelledby="ascii-loop-heading">
      <div>
        <h2 id="ascii-loop-heading" className="text-sm font-semibold text-port-text">ASCII image loop</h2>
        <p className="text-xs text-port-text-muted">Turn a still image into a silent 4-second MP4 loop. Runs locally without a model.</p>
      </div>
      <div className="flex flex-wrap items-end gap-3">
        <div className="min-w-0">
          <label htmlFor="ca-ascii-upload" className={labelClass}>Upload a still image</label>
          <input id="ca-ascii-upload" type="file" accept={UPLOAD_IMAGE_ACCEPT} disabled={locked} className={fileInputClass}
            onChange={(event) => {
              const file = event.target.files?.[0];
              event.target.value = '';
              if (file) void upload(file);
            }} />
        </div>
        {choices.length > 0 && (
          <div className="min-w-0 max-w-full">
            <label htmlFor="ca-ascii-image" className={labelClass}>Source image</label>
            <select id="ca-ascii-image" className={inputClass} value={selected?.filename || ''} disabled={locked}
              onChange={(event) => setFilename(event.target.value)}>
              <option value="">Choose an uploaded image</option>
              {choices.map(choice => <option key={choice.filename} value={choice.filename}>{choice.label || choice.filename}</option>)}
            </select>
          </div>
        )}
        <button type="button" className={buttonPrimary} disabled={!selected || locked} onClick={() => void render()}>
          {uploading ? 'Uploading…' : starting ? 'Queuing…' : 'Render ASCII loop'}
        </button>
      </div>
      {busy && <p className="text-xs text-port-text-muted">
        <JobProgress icon={null} label={latest?.type === 'progress' ? 'Rendering ASCII loop…' : 'ASCII loop queued'}
          percent={latest?.type === 'progress' ? (latest.progress || 0) * 100 : null} barLabel="ASCII loop progress" />
      </p>}
      {closed && !video && (
        <div role="alert" className="text-xs text-port-text-muted">
          {latest?.type === 'error' ? `ASCII loop failed: ${latest.error}` :
            latest?.type === 'canceled' || latest?.type === 'cancelled' ? 'ASCII loop canceled.' : 'Render status is unavailable.'}
          {' '}<Link to="/media/history" className="text-port-accent hover:underline">Open Media History</Link>
        </div>
      )}
      {video?.path && (
        <>
          <p role="status" className="sr-only">ASCII loop ready.</p>
          <video controls loop muted src={video.path} className="max-h-80 w-full rounded bg-black" aria-label="Rendered ASCII image loop" />
          <Link to="/media/history" className="text-xs text-port-accent hover:underline">Saved to Media History</Link>
        </>
      )}
    </section>
  );
}
