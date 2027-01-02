/**
 * Ordered references for a reference-to-video model or supporting-image lane.
 * The first-frame input above is image 1 (unless `withInputImage={false}`);
 * rows here hold either a gallery filename (`string`) or a one-off `File`/`Blob`
 * uploaded specifically for this video generation. Clips are prior renders;
 * voices are uploaded audio files.
 */
import { useEffect, useRef, useState } from 'react';
import { MAX_REFERENCE_IMAGE_UPLOADS } from '../../../../server/lib/video/videoGenRequestFields.js';
import { ListPlus, Upload, X } from '../icons';
import FilePickerButton from '../ui/FilePickerButton';
import GalleryPickButton from './GalleryPickButton';
import ImagePreview from './ImagePreview';

const isBlobEntry = (value) => value instanceof Blob;

// Track object URLs per File/Blob reference and revoke them when removed or unmounted.
function useBlobPreviewUrls(entries) {
  const mapRef = useRef(new Map());
  const [urls, setUrls] = useState(() => new Map());

  useEffect(() => {
    const blobs = entries.filter(isBlobEntry);
    const active = new Set(blobs);
    const next = new Map();
    let changed = false;
    for (const [blob, url] of mapRef.current.entries()) {
      if (active.has(blob)) next.set(blob, url);
      else {
        URL.revokeObjectURL(url);
        changed = true;
      }
    }
    for (const blob of blobs) {
      if (!next.has(blob)) {
        next.set(blob, URL.createObjectURL(blob));
        changed = true;
      }
    }
    if (changed || next.size !== mapRef.current.size) {
      mapRef.current = next;
      setUrls(new Map(next));
    }
  }, [entries]);

  useEffect(() => () => {
    for (const url of mapRef.current.values()) URL.revokeObjectURL(url);
    mapRef.current.clear();
  }, []);

  return urls;
}

export default function ReferenceImagesPanel({
  maxImages, files = [], onAdd, onBrowse, onUpload, onUploadFiles, onRemove,
  maxVideos = 0, videoIds = [], history = [], onAddVideo, onPickVideo, onRemoveVideo,
  maxAudios = 0, audioFiles = [], onAddAudio, onRemoveAudio, withInputImage = true,
}) {
  // `withInputImage={false}`: a reference-only render (no start frame), so every row is a reference.
  const offset = withInputImage ? 1 : 0;
  const maxExtra = Math.max(0, maxImages - offset);
  const blobUrls = useBlobPreviewUrls(files);
  const openSlots = Math.max(0, maxExtra - files.filter(Boolean).length);
  // Why each row stays behind, in step with `splitReferenceImages` in buildVideoGenPayload:
  // empty rows take no slot, then the model limit applies, then the one-off upload limit.
  let filled = 0;
  let uploads = 0;
  const notSent = files.map((entry) => {
    if (!entry) return null;
    filled += 1;
    if (filled > maxExtra) return `Not sent: this model takes ${maxExtra}`;
    if (isBlobEntry(entry)) uploads += 1;
    return isBlobEntry(entry) && uploads > MAX_REFERENCE_IMAGE_UPLOADS
      ? `Not sent: one clip takes ${MAX_REFERENCE_IMAGE_UPLOADS} one-off uploads`
      : null;
  });
  return (
    <section aria-label="Reference images" className="space-y-2 border border-port-border rounded p-3">
      <div className="flex items-center justify-between">
        <h3 className="text-xs font-semibold text-gray-300">Reference images</h3>
        <span className="text-[10px] text-gray-500">{files.length + offset}/{maxImages}{withInputImage ? ' incl. input image' : ''}</span>
      </div>
      {files.map((entry, i) => {
        const isUpload = isBlobEntry(entry);
        const slotNumber = i + 1 + offset;
        const previewSrc = isUpload ? blobUrls.get(entry) : (entry ? `/data/images/${entry}` : null);
        const previewLabel = isUpload ? (entry.name || `Reference upload ${slotNumber}`) : entry;
        return (
          <div key={i} className="flex items-start gap-2">
            <div className="flex-1 space-y-1">
              {notSent[i] && <p className="text-[10px] text-port-warning">{notSent[i]}</p>}
              <div className={`flex flex-wrap items-center gap-2 ${notSent[i] ? 'opacity-50' : ''}`}>
                <div className="flex-1 min-w-[160px]">
                  <GalleryPickButton
                    label={`Reference image ${slotNumber}`}
                    filled={Boolean(entry && !isUpload)}
                    onClick={() => onBrowse(i)}
                  />
                </div>
                {onUpload && (
                  <FilePickerButton
                    accept="image/*"
                    onChange={(e) => {
                      const picked = e.target.files?.[0];
                      if (picked) onUpload(i, picked);
                    }}
                    title="Upload an image just for this video generation (not saved to gallery)"
                    className="inline-flex min-h-[34px] items-center gap-1.5 rounded border border-port-border px-2 py-1 text-[11px] text-gray-300 hover:border-port-accent hover:text-white"
                  >
                    <Upload className="w-3.5 h-3.5" />
                    <span>{isUpload ? 'Replace upload' : 'Upload for video'}</span>
                  </FilePickerButton>
                )}
              </div>
              {previewSrc && (
                <div className={`space-y-0.5 ${notSent[i] ? 'opacity-50' : ''}`}>
                  <ImagePreview src={previewSrc} alt={`Reference image ${slotNumber}`} label={previewLabel} />
                  {isUpload && (
                    <span className="block text-[10px] text-port-text-muted">Uploaded for this video only (not saved to gallery)</span>
                  )}
                </div>
              )}
            </div>
            <button
              type="button"
              onClick={() => onRemove(i)}
              aria-label={`Remove reference image ${slotNumber}`}
              className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center mt-1 p-1 text-gray-400 hover:text-port-error"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        );
      })}
      <div className="flex flex-wrap items-center gap-3">
        <button
          type="button"
          onClick={onAdd}
          disabled={files.length >= maxExtra}
          className="flex items-center gap-1.5 text-[11px] text-port-accent hover:text-port-accent/80 disabled:opacity-40 disabled:cursor-not-allowed"
        >
          <ListPlus className="w-3.5 h-3.5" /> Add reference image
        </button>
        {onUploadFiles && (
          <FilePickerButton
            multiple
            accept="image/*"
            disabled={openSlots <= 0}
            onChange={(e) => {
              const picked = Array.from(e.target.files || []);
              if (picked.length) onUploadFiles(picked);
            }}
            title="Upload one or more images specifically as reference images for this video generation (not added to gallery)"
            className="inline-flex items-center gap-1.5 text-[11px] text-gray-300 hover:text-white disabled:opacity-40 disabled:cursor-not-allowed"
          >
            <Upload className="w-3.5 h-3.5" /> Upload for this video
          </FilePickerButton>
        )}
      </div>
      <p className="text-[10px] text-gray-500 leading-snug">
        {withInputImage ? 'The input image is read first, then these in order.' : 'Read in this order.'}{' '}
        Pick from your gallery (or upload to save there), or upload directly for this video only.
      </p>
      {maxVideos > 0 && (
        <div className="space-y-1.5 border-t border-port-border/50 pt-2">
          <div className="flex items-center justify-between">
            <span className="text-[11px] font-medium text-gray-400">Reference clips</span>
            <span className="text-[10px] text-gray-500">{videoIds.length}/{maxVideos}</span>
          </div>
          {videoIds.map((id, i) => (
            <div key={i} className="flex items-center gap-2">
              <select
                value={id}
                onChange={(e) => onPickVideo(i, e.target.value)}
                aria-label={`Reference clip ${i + 1}`}
                className="flex-1 min-w-0 bg-port-bg border border-port-border rounded px-2 py-1.5 text-xs text-white focus:outline-hidden focus:border-port-accent"
              >
                <option value="">Pick a previous render…</option>
                {id && !history.some((video) => video.id === id) && (
                  <option value={id}>{id} (not in loaded history)</option>
                )}
                {history.map((v) => (
                  <option key={v.id} value={v.id}>{(v.prompt || v.filename || v.id).slice(0, 80)}</option>
                ))}
              </select>
              <button
                type="button"
                onClick={() => onRemoveVideo(i)}
                aria-label={`Remove reference clip ${i + 1}`}
                className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center p-1 text-gray-400 hover:text-port-error"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          ))}
          <button
            type="button"
            onClick={onAddVideo}
            disabled={videoIds.length >= maxVideos}
            className="flex items-center gap-1.5 text-[11px] text-port-accent hover:text-port-accent/80 disabled:opacity-40 disabled:cursor-not-allowed"
          >
            <ListPlus className="w-3.5 h-3.5" /> Add reference clip
          </button>
        </div>
      )}
      {maxAudios > 0 && (
        <div className="space-y-1.5 border-t border-port-border/50 pt-2">
          <div className="flex items-center justify-between">
            <span className="text-[11px] font-medium text-gray-400">Voice references</span>
            <span className="text-[10px] text-gray-500">{audioFiles.length}/{maxAudios}</span>
          </div>
          {audioFiles.map((file, i) => (
            <div key={i} className="flex items-center gap-2 text-[11px] text-gray-300">
              <span className="flex-1 min-w-0 truncate" title={file.name}>{file.name}</span>
              <button
                type="button"
                onClick={() => onRemoveAudio(i)}
                aria-label={`Remove voice reference ${i + 1}`}
                className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center p-1 text-gray-400 hover:text-port-error"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          ))}
          {audioFiles.length < maxAudios && (
            <FilePickerButton
              id="reference-audio-input"
              accept="audio/*"
              className="inline-flex items-center gap-1.5 text-[11px] text-port-accent hover:text-port-accent/80"
              onChange={(e) => {
                const picked = e.target.files?.[0];
                if (picked) onAddAudio(picked);
              }}
            >
              <Upload className="w-3.5 h-3.5" /> Add voice reference
            </FilePickerButton>
          )}
        </div>
      )}
    </section>
  );
}
