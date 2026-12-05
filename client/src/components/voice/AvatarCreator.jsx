import { useCallback, useRef, useState } from 'react';
import { generateImage } from '../../services/apiImageVideo.js';
import { Link } from '../../lib/router/index.js';
import { Sparkles } from '../icons';

import GalleryImagePicker from '../imageGen/GalleryImagePicker';
import MediaJobThumb from '../pipeline/MediaJobThumb';
import AutoSizeTextarea from '../ui/AutoSizeTextarea';

const key = 'satphone-key inline-flex min-h-11 items-center justify-center gap-1.5 rounded-lg border px-3 font-mono text-xs font-semibold uppercase tracking-wider disabled:opacity-45';
const AVATAR_EDGE = 1024;

export default function AvatarCreator({ onCreated }) {
  const [prompt, setPrompt] = useState('');
  const [reference, setReference] = useState(null);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [job, setJob] = useState(null);
  const [submitting, setSubmitting] = useState(false);
  const submittingRef = useRef(false);

  const generate = async (event) => {
    event?.preventDefault();
    const text = prompt.trim();
    if (!text || submittingRef.current) return;
    submittingRef.current = true;
    setSubmitting(true);
    try {
      // The prompt is sent exactly as written; the saved Image Gen backend and model render it.
      // `collectionName` files the render into Avatars even if this view closes first.
      const result = await generateImage({
        prompt: text, width: AVATAR_EDGE, height: AVATAR_EDGE, collectionName: 'Avatars',
        ...(reference && { referenceImageFiles: [reference.filename] }),
      })
        .catch(() => null);
      if (!result) return;
      setPrompt((current) => (current === text ? '' : current));
      if (result.jobId) setJob({ jobId: result.jobId, filename: null });
      else if (result.filename) {
        setJob({ jobId: null, filename: result.filename });
        onCreated(result.filename);
      }
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  };

  const filed = useCallback((filename) => { onCreated(filename); }, [onCreated]);

  return (
    <>
      <form onSubmit={generate} className="flex flex-col gap-2">
        <label htmlFor="avatar-create-prompt" className="font-mono text-[10px] uppercase tracking-[0.14em] text-port-text-muted">
          Create an avatar
        </label>
        <AutoSizeTextarea
          id="avatar-create-prompt"
          rows={2}
          value={prompt}
          onChange={(event) => setPrompt(event.target.value)}
          onKeyDown={(event) => { if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) generate(event); }}
          placeholder="Head-and-shoulders portrait facing the camera, neutral expression, soft studio light…"
          className="min-h-[60px] w-full rounded-xl border border-port-border bg-port-bg px-3 py-2 text-sm text-port-text placeholder:text-port-text-muted focus:border-port-accent"
        />
        <p className="text-[11px] text-port-text-muted">
          Renders a square image with your saved <Link to="/media/image" className="underline hover:text-port-text">Image Gen</Link> settings.
          A centered, front-facing face animates best.
        </p>
        <div className="flex flex-wrap items-center gap-2">
          <button type="button" disabled={submitting} onClick={() => setPickerOpen(true)} className={`${key} text-port-text`}>
            {reference ? 'Change reference image' : 'Choose reference from Media History'}
          </button>
          {reference && (
            <>
              <span className="inline-flex min-w-0 max-w-full items-center gap-2 text-xs text-port-text" title={reference.filename}>
                <img src={reference.thumbnailUrl || reference.previewUrl} alt="" className="size-10 shrink-0 rounded object-cover" />
                <span className="truncate">{reference.filename}</span>
              </span>
              <button type="button" disabled={submitting} onClick={() => setReference(null)} className={`${key} text-port-text`}>
                Remove reference image
              </button>
            </>
          )}
        </div>
        <p className="text-[11px] text-port-text-muted">
          Optional. Search by image name or keyword. Your Image Gen model must support reference images.
        </p>
        <div className="flex flex-wrap items-center gap-2">
          <button type="submit" disabled={!prompt.trim() || submitting} className={`${key} text-port-accent-text`}>
            <Sparkles size={13} aria-hidden="true" />
            {submitting ? 'Submitting…' : 'Generate avatar'}
          </button>
        </div>
        {job && (
          <div className="w-32">
            <MediaJobThumb
              jobId={job.jobId || job.filename}
              fallbackFilename={job.jobId ? null : job.filename}
              onFilename={job.jobId ? filed : null}
              size="fill"
              label="New avatar"
            />
          </div>
        )}
      </form>
      <GalleryImagePicker open={pickerOpen} onClose={() => setPickerOpen(false)} onSelect={setReference} />
    </>
  );
}
