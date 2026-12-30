/** Media attachment controls for creating and editing X drafts using PortOS gallery pickers and direct import. */

import { useState } from 'react';
import { Image as ImageIcon, RefreshCw, Upload, Video as VideoIcon } from '../icons';
import GalleryImagePicker from '../imageGen/GalleryImagePicker';
import GalleryVideoPicker from '../videoGen/GalleryVideoPicker';
import FilePickerButton from '../ui/FilePickerButton';
import { importGalleryFile } from '../../services/apiMedia';
import XDraftAttachments, { X_DRAFT_MAX_IMAGES } from './XDraftAttachments';

const IMPORT_ACCEPT = 'image/png,image/jpeg,image/webp,image/gif,video/mp4,video/webm,video/quicktime,video/x-m4v,.png,.jpg,.jpeg,.webp,.gif,.mp4,.webm,.mov,.m4v';
const controlButton = 'inline-flex min-h-[38px] items-center gap-1.5 rounded border border-port-border px-2.5 py-1.5 text-xs text-port-text hover:border-port-accent hover:text-port-text disabled:cursor-not-allowed disabled:opacity-40';

function durationFromVideo(item) {
  const raw = item?.raw || item;
  const direct = typeof raw?.durationSec === 'number' && Number.isFinite(raw.durationSec) && raw.durationSec > 0
    ? raw.durationSec
    : (typeof raw?.duration === 'number' && Number.isFinite(raw.duration) && raw.duration > 0 ? raw.duration : null);
  if (direct != null) return Math.round(direct * 10) / 10;
  const frames = Number(raw?.numFrames);
  const fps = Number(raw?.fps);
  if (Number.isFinite(frames) && frames > 0 && Number.isFinite(fps) && fps > 0) {
    return Math.round((frames / fps) * 10) / 10;
  }
  return null;
}

function attachmentFromGalleryItem(item) {
  if (!item) return null;
  if (item.kind === 'video') {
    const ref = item.id || item.ref;
    const filename = item.filename || `${ref}.mp4`;
    const mediaUrl = item.downloadUrl || `/data/videos/${encodeURIComponent(filename)}`;
    const thumbnailUrl = item.previewUrl || (item.thumbnail ? `/data/video-thumbnails/${encodeURIComponent(item.thumbnail)}` : null);
    return {
      kind: 'video',
      ref,
      mediaKey: `video:${ref}`,
      filename,
      mimeType: 'video/mp4',
      mediaUrl,
      previewUrl: thumbnailUrl,
      thumbnailUrl,
      width: Number.isInteger(item.width) ? item.width : (Number.isInteger(item.raw?.width) ? item.raw.width : null),
      height: Number.isInteger(item.height) ? item.height : (Number.isInteger(item.raw?.height) ? item.raw.height : null),
      durationSec: durationFromVideo(item),
      fileSizeBytes: Number.isFinite(item.fileSizeBytes) ? item.fileSizeBytes : null,
      missing: false,
    };
  }
  const ref = item.filename || item.ref;
  const mediaUrl = item.downloadUrl || item.path || `/data/images/${encodeURIComponent(ref)}`;
  const thumbnailUrl = item.thumbnailUrl || item.previewUrl || mediaUrl;
  return {
    kind: 'image',
    ref,
    mediaKey: `image:${ref}`,
    filename: ref,
    mimeType: 'image/png',
    mediaUrl,
    previewUrl: thumbnailUrl,
    thumbnailUrl,
    width: Number.isInteger(item.width) ? item.width : (Number.isInteger(item.raw?.width) ? item.raw.width : null),
    height: Number.isInteger(item.height) ? item.height : (Number.isInteger(item.raw?.height) ? item.raw.height : null),
    durationSec: null,
    fileSizeBytes: Number.isFinite(item.fileSizeBytes) ? item.fileSizeBytes : null,
    missing: false,
  };
}

function attachmentFromImport(imported) {
  if (imported.kind === 'video') {
    return attachmentFromGalleryItem({
      kind: 'video',
      id: imported.ref,
      filename: imported.data?.filename || `${imported.ref}.mp4`,
      thumbnail: imported.data?.thumbnail || null,
      width: imported.data?.width,
      height: imported.data?.height,
      durationSec: imported.data?.durationSec ?? imported.data?.duration,
      numFrames: imported.data?.numFrames,
      fps: imported.data?.fps,
      fileSizeBytes: imported.data?.fileSizeBytes,
      raw: imported.data,
    });
  }
  return attachmentFromGalleryItem({
    kind: 'image',
    filename: imported.ref,
    path: imported.data?.path,
    width: imported.data?.width,
    height: imported.data?.height,
    fileSizeBytes: imported.data?.fileSizeBytes,
    raw: imported.data,
  });
}

export default function XDraftMediaEditor({ attachments = [], onChange, disabled = false }) {
  const [picker, setPicker] = useState(null); // { kind: 'image' | 'video', replaceIndex: number | null }
  const [importing, setImporting] = useState(false);
  const [mediaError, setMediaError] = useState('');

  const hasVideo = attachments.some((item) => item.kind === 'video');
  const hasImages = attachments.some((item) => item.kind === 'image');
  const imageCount = attachments.filter((item) => item.kind === 'image').length;
  const canAddImage = !disabled && !importing && !hasVideo && imageCount < X_DRAFT_MAX_IMAGES;
  const canAddVideo = !disabled && !importing && !hasImages && !hasVideo;

  const applyAttachment = (nextItem, replaceIndex = null) => {
    if (!nextItem?.ref) return;
    setMediaError('');
    if (replaceIndex != null && replaceIndex >= 0 && replaceIndex < attachments.length) {
      const duplicate = attachments.some((item, index) => index !== replaceIndex && item.kind === nextItem.kind && item.ref === nextItem.ref);
      if (duplicate) {
        setMediaError('That media item is already attached to this draft.');
        return;
      }
      const next = attachments.slice();
      next[replaceIndex] = nextItem;
      onChange(next);
      return;
    }

    if (attachments.some((item) => item.kind === nextItem.kind && item.ref === nextItem.ref)) {
      setMediaError('That media item is already attached to this draft.');
      return;
    }
    if (nextItem.kind === 'video') {
      if (hasImages || hasVideo) {
        setMediaError('An X draft can attach up to 4 images or 1 video, not both.');
        return;
      }
      onChange([nextItem]);
      return;
    }
    if (hasVideo) {
      setMediaError('Remove the attached video before adding images.');
      return;
    }
    if (imageCount >= X_DRAFT_MAX_IMAGES) {
      setMediaError(`An X draft can attach at most ${X_DRAFT_MAX_IMAGES} images.`);
      return;
    }
    onChange([...attachments, nextItem]);
  };

  const handleGallerySelect = (item) => {
    const nextItem = attachmentFromGalleryItem(item);
    applyAttachment(nextItem, picker?.replaceIndex ?? null);
  };

  const handleImport = async (event) => {
    const file = event.target.files?.[0];
    if (!file) return;
    setMediaError('');
    setImporting(true);
    try {
      const imported = await importGalleryFile(file, { silent: true });
      applyAttachment(attachmentFromImport(imported), null);
    } catch (err) {
      setMediaError(err?.message || 'Could not import media file.');
    } finally {
      setImporting(false);
    }
  };

  const handleMove = (fromIndex, toIndex) => {
    if (toIndex < 0 || toIndex >= attachments.length) return;
    setMediaError('');
    const next = attachments.slice();
    const [moved] = next.splice(fromIndex, 1);
    next.splice(toIndex, 0, moved);
    onChange(next);
  };

  const handleRemove = (index) => {
    setMediaError('');
    onChange(attachments.filter((_, i) => i !== index));
  };

  const handleReplace = (index, kind) => {
    setMediaError('');
    setPicker({ kind, replaceIndex: index });
  };

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          className={controlButton}
          disabled={!canAddImage}
          onClick={() => { setMediaError(''); setPicker({ kind: 'image', replaceIndex: null }); }}
        >
          <ImageIcon size={14} /> Attach image
        </button>
        <button
          type="button"
          className={controlButton}
          disabled={!canAddVideo}
          onClick={() => { setMediaError(''); setPicker({ kind: 'video', replaceIndex: null }); }}
        >
          <VideoIcon size={14} /> Attach video
        </button>
        <FilePickerButton
          accept={IMPORT_ACCEPT}
          onChange={handleImport}
          disabled={disabled || importing || hasVideo || imageCount >= X_DRAFT_MAX_IMAGES}
          className={controlButton}
          title="Import an image or video from disk into your PortOS gallery and attach it"
        >
          {importing ? <><RefreshCw size={14} className="animate-spin" /> Importing…</> : <><Upload size={14} /> Import media</>}
        </FilePickerButton>
        <span className="text-xs text-port-text-muted">
          {hasVideo
            ? '1 video attached (max 1 video per post)'
            : `${imageCount}/${X_DRAFT_MAX_IMAGES} images · or 1 video`}
        </span>
      </div>

      {mediaError && <p role="alert" className="text-xs text-port-error">{mediaError}</p>}

      <XDraftAttachments
        attachments={attachments}
        editable
        disabled={disabled || importing}
        onReplace={handleReplace}
        onRemove={handleRemove}
        onMove={handleMove}
        onAltTextChange={(index, altText) => onChange(attachments.map((item, i) => i === index ? { ...item, altText } : item))}
      />

      <GalleryImagePicker
        open={picker?.kind === 'image'}
        onClose={() => setPicker(null)}
        onSelect={handleGallerySelect}
        allowUpload
      />
      <GalleryVideoPicker
        open={picker?.kind === 'video'}
        onClose={() => setPicker(null)}
        onSelect={handleGallerySelect}
        allowUpload
        uploadToGallery
      />
    </div>
  );
}
