import { isYoutubeVideoUrl } from '../../../lib/youtubeUrl.js';
import { activeTrackSunoUrl } from '../../../../../server/lib/sunoSong.js';
import { hasPublishReceipt, shortsMasterChoice, shortsMasterLabel } from '../../../../../server/lib/musicVideo/musicVideoPublishExports.js';
import { nativeRenderLabel, nativeTargetUsesVideo, releaseNativeRenders, NATIVE_VERTICAL_TARGETS, nativeRenderCurrent, nativeTargetAcceptsRender, nativeRenderForTarget } from '../../../../../server/lib/musicVideo/releaseVariants.js';
import { releaseLinkUrl } from '../../../../../server/lib/musicVideo/musicVideoCrossLinks.js';
import useTrackRecord from '../../../hooks/useTrackRecord.js';
import LimitedTextarea from '../../ui/LimitedTextarea.jsx';
import XLongPostNotice from './XLongPostNotice.jsx';
import { PUBLISH_X_POST_MAX, isLongXPost } from '../../../../../server/lib/musicVideo/publishCopyLimits.js';
import { ACCOUNT_OPTION } from '../../../../../server/lib/musicVideo/musicVideoPublishAccount.js';
import { copyToClipboard } from '../../../lib/clipboard.js';
import { toDateTimeInput } from '../../../lib/dateTimeInput.js';
import { inputXsFullClass as inputCls } from '../controlClasses.js';
import { useEffect, useRef, useState } from 'react';
import ConfirmButtonPair from '../../ui/ConfirmButtonPair.jsx';
import { safeReadJsonStorage, safeRemoveStorage } from '../../../lib/safeStorage.js';
import { ExternalLink, X as XIcon, LogIn, Link as LinkIcon, Check, ChevronDown, ChevronRight, ImageOff, ImagePlus, Undo2 } from '../../icons';
import OpenTabLink from '../../browser/OpenTabLink';
import PublishCard from './PublishCard.jsx';
import GalleryImagePicker from '../../imageGen/GalleryImagePicker';
import MediaImage from '../../MediaImage';
import ListLoadError from '../../ui/ListLoadError.jsx';
import JobProgress from '../../ui/JobProgress.jsx';
import { DISTROKID_GENRES, DISTROKID_REMEMBERED_OPTIONS, suggestDistrokidGenres } from '../../../../../server/lib/distrokidGenres.js';
import { publishRowAnchor } from '../../../lib/musicVideoStages.js';
import { onRadioGroupKeyDown } from '../../../lib/a11yKeyboard.js';
import { formatCount, formatDateTime, formatDurationSec as fmtSec } from '../../../lib/formatters.js';

// Where the release goes, in posting order: the full video first so every
// other post can link to it.
export const PUBLISH_TARGETS = [
  { target: 'youtube', label: 'YouTube', note: 'The final render with thumbnail and captions' },
  { target: 'suno', label: 'Suno', note: 'Publishes the song with the cover and a link to the video' },
  { target: 'sunoHook', label: 'Suno Hook', note: 'A 9:16 cut (the newest by default) set to its window of the song. You press Post' },
  { target: 'x', label: 'X thread', note: 'Hook with the social video (up to 1080p), then the story, prompt and links' },
  {
    target: 'linkedin', label: 'LinkedIn', accountPlaceholder: 'Your name',
    note: 'Share your note with the YouTube link or upload the video. Click View post after publishing to record its link.',
  },
  {
    target: 'facebook', label: 'Facebook', accountPlaceholder: 'Your name or Page',
    note: 'Share your note with the YouTube link or upload the video. Open the post to record its link. Check the active profile or Page before posting.',
  },
  { target: 'shorts', label: 'YouTube Shorts', note: 'Original square or portrait video when eligible, or a 9:16 cut' },
  { target: 'tiktok', label: 'TikTok', note: 'A 9:16 cut (the newest by default)' },
  { target: 'instagram', label: 'Instagram Reels', note: 'A 9:16 cut (the newest by default)' },
  { target: 'reddit', label: 'Reddit', note: 'A native video post to r/aivideo (title and flair, no body)' },
  { target: 'stackerNews', label: 'Stacker News', note: 'A link post to the full video' },
  {
    target: 'substack', label: 'Substack', accountPlaceholder: 'name.substack.com',
    note: 'A native video draft with your title, subtitle and body, or an article with a YouTube embed. You review and publish in Substack',
  },
  { target: 'substackNotes', label: 'Substack Notes', note: 'A standalone Note with a short video or link to the full release. Opens Notes with the prepared caption and video file for manual attachment; verify your active profile and post there.' },
  {
    // `accountPlaceholder` marks an account that is a name, not an @handle.
    target: 'distrokid', label: 'DistroKid', accountPlaceholder: 'Artist name',
    note: 'The song as a single to Spotify, Apple Music, YouTube Music and the other stores, with a square cover and the distributor’s required contribution disclosures. Review the draft and press Upload on DistroKid',
    linkPlaceholder: 'Store link, if you have one',
  },
];

// The DistroKid answers the director gives once (songwriter legal name and
// role, language, Apple credits) are kept in settings with the platform, so
// every project on every device refills them. The store-profile answer is
// never kept: new profiles are per first release. Older installs kept a few
// on this device only (SONGWRITER_KEY); those seed the settings once.
const SONGWRITER_KEY = 'portos.musicVideo.distrokidSongwriter';
const LEGACY_REMEMBERED = { songwriterFirst: 'first', songwriterLast: 'last', songwriterRole: 'role', language: 'language', performerRole: 'performerRole' };
// Options that ARE the account named under Where you post: editing one here updates it there.
const REMEMBERED_OPTIONS = { distrokid: DISTROKID_REMEMBERED_OPTIONS };

const summaryRows = (summary) => Object.entries(summary || {})
  .filter(([, v]) => v != null && v !== '' && (typeof v !== 'object' || (Array.isArray(v) && v.every((x) => typeof x === 'string'))))
  .map(([k, v]) => [k, Array.isArray(v) ? v.join(' · ') : String(v)]);

const VERTICAL_TARGETS = ['shorts', 'tiktok', 'instagram'];

/**
 * Postable 9:16 cuts, oldest first (mirrors the server's list and pick in publish/payloads.js).
 * The server refuses any excerpt with a dependency change, which the record presents as a
 * dependencyState other than 'current' ('stale' or 'unknown').
 */
function verticalCutChoices(project) {
  const kit = project?.publishKit || {};
  const cuts = (project?.excerpts || [])
    .filter((e) => e?.status === 'complete' && e.aspect === '9:16' && e.filename)
    .map((e) => ({ id: e.id, filename: e.filename, startSec: e.startSec, endSec: e.endSec, leadSec: e.leadSec, layout: 'native', stale: e.dependencyState?.status !== 'current', label: `Social cut ${fmtSec(e.startSec ?? 0)}-${fmtSec(e.endSec ?? 0)}` }));
  const crop = (kit.exports || []).find((e) => e.kind === 'vertical-9x16' && e.filename);
  if (crop && (kit.master?.renderHistoryId ?? null) === (project?.renderHistoryId ?? null)) {
    const layout = ['native', 'crop', 'framed'].includes(crop.layout) ? crop.layout : 'fit';
    const layoutLabel = layout === 'crop' ? 'custom crop' : layout === 'framed' ? 'framed 16:9' : layout;
    cuts.unshift({ id: 'kit-vertical', filename: crop.filename, layout, stale: false, fitReason: crop.fitReason, startSec: crop.startSec ?? 0, endSec: crop.endSec ?? 0,
      label: `Kit vertical (${layoutLabel}) ${fmtSec(crop.startSec ?? 0)}-${fmtSec(crop.endSec ?? 0)}` });
  }
  return cuts;
}

/** The song's length, and the current final's when its opening or ending makes it differ (else null). */
function fullEditLengths(project) {
  const master = project?.publishKit?.master;
  const songSec = project?.audioAnalysis?.durationSec;
  const finalSec = master && (master.renderHistoryId ?? null) === (project.renderHistoryId ?? null) ? master.durationSec : null;
  return { songSec, videoSec: finalSec > 0 && Math.abs(finalSec - songSec) > 0.1 ? finalSec : null };
}

/** What a cut from the start covers: the whole finished video (an imported one says so by `leadSec`) or the song alone. */
function cutCoverage(cut, { songSec, videoSec }) {
  if (cut.startSec !== 0) return '';
  const lasts = sec => Math.abs(cut.endSec - sec) < 0.1;
  if (cut.leadSec != null || lasts(videoSec ?? NaN)) return 'Full video · ';
  if (lasts(songSec)) return videoSec ? 'Song only · ' : 'Full video · ';
  return '';
}

/** The cut a fill posts: the director's pick, else the newest fresh one. */
const postedCut = (cuts, cutId) => (cutId ? cuts.find((c) => c.id === cutId) : cuts.filter((c) => !c.stale).at(-1)) || null;

const FIT_REASONS = {
  changed: 'the composition changed after the final render',
  unavailable: 'the composition has no 9:16 layout, or its 9:16 render failed',
  footage: 'a footage edit has no 9:16 layout of its own',
};
// Styles that can lay themselves out at 9:16 for one window. A Blender film is not one: its
// frame size is a render setting of the whole film, so a vertical cut means rendering it at that size.
const SEEKED_MODES = ['document', 'code', 'eidoverse'];

/**
 * A fitted cut (the master over a blurred fill of itself) reads as a square on a phone
 * (#10860). Say so, and for a composition that can lay itself out at 9:16, offer a native render
 * of the same window: it becomes the newest cut, so the next fill posts it.
 */
function FittedCutNotice({ project, cut, excerpts }) {
  const canRender = SEEKED_MODES.includes(project?.composition?.mode) && excerpts?.startExcerpt;
  const failed = (project?.excerpts || []).filter((e) => e?.aspect === '9:16' && e.status === 'error' && e.error).at(-1);
  return (
    <div className="@sm:col-span-2 rounded border border-port-warning/40 bg-port-warning/10 p-2 text-xs space-y-1.5">
      <p role="status">
        This cut is fitted: the frame over a blurred copy of itself, so it reads as a square on a phone
        {FIT_REASONS[cut.fitReason] ? ` (${FIT_REASONS[cut.fitReason]})` : ''}.
      </p>
      {canRender && (
        excerpts.rendering ? (
          <p className="text-port-text-muted"><JobProgress icon={null} label="Rendering a native 9:16 cut…" percent={excerpts.progress || 0} barLabel="Native cut progress" /></p>
        ) : (
          <button type="button" disabled={excerpts.occupied}
            onClick={() => excerpts.startExcerpt(cut.startSec, cut.endSec, { aspect: '9:16', fade: true })}
            className="border border-port-border disabled:opacity-50 rounded px-2 py-1.5 min-h-[44px] pointer-fine:sm:min-h-0">
            Render a native 9:16 cut of {fmtSec(cut.startSec)}-{fmtSec(cut.endSec)}
          </button>
        )
      )}
      {canRender && !excerpts.rendering && failed && <p role="status" className="text-port-error break-words">The last 9:16 render failed: {failed.error}</p>}
      {project?.composition?.mode === 'blender' && (
        <p className="text-port-text-muted">
          A Blender film has one frame size, set under Settings in Blender film on Shots. A native vertical cut means rendering the film at 9:16 there.
        </p>
      )}
    </div>
  );
}

/** The story reply's image, picked by sight: a tile per video frame, any gallery image (or an upload), plus "No image". */
function StoryImagePicker({ idFor, thumbnails, frame, galleryFile, onFrame, onGallery }) {
  const [pickerOpen, setPickerOpen] = useState(false);
  const tile = (selected) => `relative rounded overflow-hidden border-2 aspect-video min-h-[44px] ${selected ? 'border-port-accent ring-2 ring-port-accent/40' : 'border-port-border'}`;
  const mark = <span className="absolute top-1 right-1 rounded-full bg-port-accent text-port-on-accent p-0.5" aria-hidden="true"><Check size={12} /></span>;
  const none = !frame && !galleryFile;
  const frameSelected = !galleryFile && thumbnails.includes(frame);
  // Roving tabindex lands on the checked radio, or the first ("No image") when the saved frame is not in this list.
  let roving = 'none';
  if (galleryFile) roving = 'gallery';
  else if (frameSelected) roving = 'frame';
  return (
    <div className="space-y-0.5 min-w-0">
      <span id={idFor('storyImage')} className="block text-[11px] text-port-text-muted">Image on the story reply (optional)</span>
      <div className="grid grid-cols-3 @sm:grid-cols-4 gap-2">
        <div role="radiogroup" aria-labelledby={idFor('storyImage')} onKeyDown={onRadioGroupKeyDown} className="contents">
          <button type="button" role="radio" aria-checked={none} tabIndex={roving === 'none' ? 0 : -1} onClick={() => onFrame('')}
            className={`${tile(none)} flex items-center justify-center gap-1 bg-port-bg text-xs text-port-text-muted`}>
            <ImageOff size={14} aria-hidden="true" /> No image
            {none && mark}
          </button>
          {galleryFile ? (
            <button type="button" role="radio" aria-checked="true" tabIndex={roving === 'gallery' ? 0 : -1} aria-label="Gallery image" title={galleryFile}
              onClick={() => setPickerOpen(true)} className={tile(true)}>
              <MediaImage thumbnail src={`/data/images/${encodeURIComponent(galleryFile)}`} alt="" loading="lazy" className="w-full h-full object-cover" />
              {mark}
            </button>
          ) : null}
          {thumbnails.map((name, i) => {
            const selected = !galleryFile && frame === name;
            return (
              <button key={name} type="button" role="radio" aria-checked={selected} tabIndex={roving === 'frame' && selected ? 0 : -1} aria-label={`Video frame ${i + 1}`} title={name}
                onClick={() => onFrame(name)} className={tile(selected)}>
                <MediaImage thumbnail src={`/data/video-thumbnails/${encodeURIComponent(name)}`} alt="" loading="lazy" className="w-full h-full object-cover" />
                {selected && mark}
              </button>
            );
          })}
        </div>
        <button type="button" onClick={() => setPickerOpen(true)}
          className={`${tile(false)} flex items-center justify-center gap-1 bg-port-bg text-xs text-port-text-muted`}>
          <ImagePlus size={14} aria-hidden="true" /> {galleryFile ? 'Other image…' : 'Gallery image…'}
        </button>
      </div>
      {pickerOpen && (
        <GalleryImagePicker open allowUpload onClose={() => setPickerOpen(false)}
          onSelect={(item) => { setPickerOpen(false); if (item?.filename) onGallery(item.filename); }} />
      )}
    </div>
  );
}

function NativeDestinationPicker({ project, target, options, setOption, idFor }) {
  const renders = releaseNativeRenders(project);
  const selected = project.filmVersion ? nativeRenderForTarget(project, target, options) : renders.find(render => render.renderHistoryId === options.releaseRenderId);
  return (
    <div className="space-y-1 rounded border border-port-border p-2">
      <label htmlFor={idFor('releaseRenderId')} className="block text-xs text-port-text-muted">Video format and render</label>
      <select id={idFor('releaseRenderId')} className={inputCls} value={options.releaseRenderId || ''} onChange={event => setOption('releaseRenderId', event.target.value)}>
        <option value="">{project.filmVersion ? "Current anchor (if compatible)" : "Existing release kit (original behavior)"}</option>
        {options.releaseRenderId && !renders.some(render => render.renderHistoryId === options.releaseRenderId) && <option disabled value={options.releaseRenderId}>Earlier selection · choose current render</option>}
        {renders.map(render => <option key={render.renderHistoryId} value={render.renderHistoryId} disabled={!!project.filmVersion && (!nativeRenderCurrent(project, render) || !nativeTargetAcceptsRender(target, render))}>{nativeRenderLabel(render)}</option>)}
      </select>
      <p className="text-xs text-port-text-muted">{NATIVE_VERTICAL_TARGETS.includes(target) ? 'A native vertical edit is recommended.' : 'A native horizontal master is recommended for a full video.'} Choosing a native video uses that file without reframing.</p>
      {selected && <>
        <video controls playsInline preload="metadata" aria-label="Selected native video" className="max-h-56 w-full object-contain rounded bg-port-bg" src={`/data/videos/${encodeURIComponent(selected.source.filename)}`} />
        <p className="text-xs break-all">{fmtSec(selected.durationSec)} · {selected.source.filename}</p>
        {target === 'youtube' && selected.renderHistoryId !== project.renderHistoryId && <p className="text-xs text-port-warning">The original master’s generated captions and chapters are not uploaded with an alternate edit.</p>}
      </>}
    </div>
  );
}

function TargetOptions({ target, kit, project, options, setOption, commitOption, flairs, idFor, account, excerpts, defaultSongUrl }) {
  const field = (key, label, input) => (
    <div key={key} className="space-y-0.5 min-w-0">
      <label htmlFor={idFor(key)} className="block text-[11px] text-port-text-muted">{label}</label>
      {input}
    </div>
  );
  const text = (key, label, placeholder, fallback = '') => field(key, label,
    <input id={idFor(key)} value={options[key] ?? fallback} placeholder={placeholder} onChange={(e) => setOption(key, e.target.value)}
      onBlur={(e) => commitOption(key, e.target.value)} className={inputCls} />);
  const area = (key, label) => field(key, label,
    <textarea id={idFor(key)} value={options[key] || ''} rows={3} onChange={(e) => setOption(key, e.target.value)} className={inputCls} />);

  const cuts = verticalCutChoices(project);
  const master = target === 'shorts' ? shortsMasterChoice(project) : null;
  const cut = master && !options.cutId ? null : postedCut(cuts, options.cutId);
  const fitted = !options.releaseRenderId && cut?.layout === 'fit' ? <FittedCutNotice key="fitted" project={project} cut={cut} excerpts={excerpts} /> : null;
  const cutPicker = () => {
    if (project?.filmVersion || (options.releaseRenderId && project?.source?.timelineId)) return null;
    if (!master && target !== 'x' && target !== 'substackNotes' && cuts.length < 2 && !options.cutId) return null;
    const label = master ? 'Video to post' : 'Vertical cut to post';
    return field('cutId', label, (
      <select id={idFor('cutId')} aria-label={label} value={options.cutId || ''} onChange={(e) => setOption('cutId', e.target.value)} className={inputCls}>
        <option value="">{master ? `${shortsMasterLabel(master)} (default)` : 'Newest fresh cut (default)'}</option>
        {[...cuts].reverse().map((c) => <option key={c.id} value={c.id}>{c.label}</option>)}
      </select>));
  };
  const socialDisclosure = () => {
    const policy = target === 'tiktok'
      ? 'https://support.tiktok.com/en/using-tiktok/creating-videos/ai-generated-content'
      : 'https://about.fb.com/news/2024/02/labeling-ai-generated-images-on-facebook-instagram-and-threads/';
    return <div className="min-w-0 space-y-1">
      <label className="flex items-center gap-2 text-xs min-h-[44px] pointer-fine:sm:min-h-0">
        <input type="checkbox" checked={options.aiLabel === true} onChange={(e) => setOption('aiLabel', e.target.checked)} />
        Apply the creator AI label when filling
      </label>
      <p className="text-[11px] text-port-text-muted">Off means PortOS leaves the platform’s choice unchanged, not that disclosure is unnecessary. Review before posting; realistic AI content, including fictional scenes, can require disclosure.{' '}
        <a className="underline" href={policy} target="_blank" rel="noreferrer">Disclosure rules</a>
      </p>
    </div>;
  };
  const vertical = VERTICAL_TARGETS.includes(target);
  if (target === 'youtube' || target === 'shorts') {
    return (
      <div className="grid @sm:grid-cols-2 gap-2 items-end">
        {vertical && cutPicker()}
        {fitted}
        {field('youtubeAiDisclosure', 'AI disclosure', (
          <>
            <select id={idFor('youtubeAiDisclosure')} aria-label="AI disclosure" value={options.youtubeAiDisclosure || 'studio'} className={inputCls}
              aria-describedby={idFor('youtubeAiDisclosureHelp')} onChange={(e) => setOption('youtubeAiDisclosure', e.target.value)}>
              <option value="studio">Decide in YouTube Studio (default)</option>
              <option value="yes">Yes, disclose AI use</option>
              <option value="no">No, disclosure not required</option>
            </select>
            <p id={idFor('youtubeAiDisclosureHelp')} className="text-[11px] text-port-text-muted">
              Review before publishing. AI-generated music that is the focus of the video or qualifying realistic AI content, including fictional scenes, requires disclosure.
              {' '}<a className="underline" href="https://support.google.com/youtube/answer/14328491" target="_blank" rel="noreferrer">YouTube’s disclosure rules</a>
            </p>
          </>
        ))}
        {target === 'youtube' && !!kit.chapters?.length && (
          <label htmlFor={idFor('includeChapters')} className="flex min-h-11 items-center gap-2 text-xs">
            <input id={idFor('includeChapters')} type="checkbox" checked={options.includeChapters === true}
              onChange={(e) => setOption('includeChapters', e.target.checked)} />
            Add chapters to the YouTube description
          </label>
        )}
      </div>
    );
  }
  if (vertical) return <div className="grid @sm:grid-cols-2 gap-2 items-end">{cutPicker()}{fitted}{(target === 'tiktok' || target === 'instagram') && socialDisclosure()}
    {target === 'instagram' && <div className="@sm:col-span-2 space-y-1">
      <label htmlFor={idFor('instagramShareToFacebook')} className="flex min-h-11 items-center gap-2 text-xs">
        <input id={idFor('instagramShareToFacebook')} type="checkbox" checked={options.instagramShareToFacebook !== false}
          aria-describedby={idFor('instagramShareToFacebookHelp')} onChange={e => setOption('instagramShareToFacebook', e.target.checked)} />
        Also share this reel to Facebook
      </label>
      <p id={idFor('instagramShareToFacebookHelp')} className="text-[11px] text-port-text-muted">Uses your connected Facebook destination in Instagram, without a second upload. Verify the destination before sharing; record the Facebook link separately afterward.</p>
    </div>}
  </div>;
  if (target === 'sunoHook') {
    return (
      <div className="grid @sm:grid-cols-2 gap-2 items-end">
        {text('songUrl', 'Song URL (the take the Hook plays)', 'https://suno.com/song/…', defaultSongUrl)}
        {cutPicker()}
        <label className="flex items-center gap-1.5 text-xs min-h-[44px] pointer-fine:sm:min-h-0">
          <input type="checkbox" checked={options.showLyrics === true} onChange={(e) => setOption('showLyrics', e.target.checked)} /> Show Suno's lyrics (off when the cut has its own)
        </label>
        {fitted}
      </div>
    );
  }
  if (target === 'reddit') {
    return (
      <div className="grid @sm:grid-cols-2 gap-2">
        {text('subreddit', 'Subreddit', 'aivideo')}
        {field('kind', 'Post type',
          <select id={idFor('kind')} aria-label="Post type" value={options.kind || 'video'} onChange={(e) => setOption('kind', e.target.value)} className={inputCls}>
            <option value="video">Video upload</option>
            <option value="self">Text post</option>
            <option value="link">Link to the full video</option>
          </select>)}
        {flairs?.length > 0 && field('flairId', 'Flair',
          <select id={idFor('flairId')} aria-label="Flair" value={options.flairId || ''} onChange={(e) => setOption('flairId', e.target.value)} className={inputCls}>
            <option value="">No flair</option>
            {flairs.map((f) => <option key={f.id} value={f.id}>{f.text}</option>)}
          </select>)}
        <div className="@sm:col-span-2">{area('firstComment', 'First comment (optional)')}</div>
      </div>
    );
  }
  if (target === 'linkedin' || target === 'facebook') {
    const check = (key, text) => (
      <label key={key} className="flex items-center gap-1.5 text-xs min-h-[44px] pointer-fine:sm:min-h-0">
        <input type="checkbox" checked={options[key] !== false} onChange={(e) => setOption(key, e.target.checked)} /> {text}
      </label>
    );
    return (
      <div className="space-y-2">
        {field('socialFormat', 'Post format', (
          <select id={idFor('socialFormat')} aria-label="Post format" value={options.socialFormat || 'youtube'} className={inputCls}
            onChange={(e) => setOption('socialFormat', e.target.value)}>
            <option value="youtube">Note with YouTube link (default)</option>
            <option value="native">Upload video directly</option>
          </select>
        ))}
        {options.socialFormat === 'native' && <div className="flex flex-wrap gap-x-4">
          {check('linksComment', 'Put the links (full video, song, other posts) in a first comment')}
          {target === 'facebook' && socialDisclosure()}
        </div>}
      </div>
    );
  }
  if (target === 'stackerNews') {
    return <div className="grid @sm:grid-cols-2 gap-2">{text('territory', 'Territory', 'art')}<div className="@sm:col-span-2">{area('firstComment', 'First comment (optional)')}</div></div>;
  }
  if (target === 'substackNotes') {
    return <div className="space-y-2">
      {field('substackNotesFormat', 'Note format', <select id={idFor('substackNotesFormat')} aria-label="Note format" value={options.substackNotesFormat || 'video'} className={inputCls} onChange={(e) => setOption('substackNotesFormat', e.target.value)}>
        <option value="video">Vertical video (default)</option>
        <option value="link">Link to full release</option>
      </select>)}
      {options.substackNotesFormat !== 'link' && <>{cutPicker()}{fitted}<p className="text-xs text-port-text-muted">{cuts.some(c => !c.stale && c.endSec - c.startSec <= 300) ? "Choose an existing 9:16 clip no longer than 5 minutes." : "No fresh short vertical clip is available. Render a teaser or choose Link to full release."}</p></>}
    </div>;
  }
  if (target === 'substack') {
    return <div className="space-y-2">
      {text('publication', 'Publication', account || 'name.substack.com')}
      {field('substackFormat', 'Post format', <select id={idFor('substackFormat')} aria-label="Post format" value={options.substackFormat || 'video'} className={inputCls} onChange={(e) => setOption('substackFormat', e.target.value)}>
        <option value="video">Native video (default)</option>
        <option value="article">Article with YouTube embed</option>
      </select>)}
      <p className="text-xs text-port-text-muted">{options.substackFormat === 'article' ? 'Uses the public YouTube link in the article editor.' : 'Uploads the full final render directly, without needing YouTube. Use your name.substack.com publication address.'}</p>
    </div>;
  }
  if (target === 'suno') {
    return (
      <div className="grid @sm:grid-cols-2 gap-2 items-end">
        {text('songUrl', 'Song URL (the take to publish)', 'https://suno.com/song/…', defaultSongUrl)}
        <label className="flex items-center gap-1.5 text-xs min-h-[44px] pointer-fine:sm:min-h-0">
          <input type="checkbox" checked={options.pin !== false} onChange={(e) => setOption('pin', e.target.checked)} /> Pin to profile
        </label>
      </div>
    );
  }
  if (target === 'distrokid') {
    const check = (key, label, fallback) => (
      <label key={key} className="flex items-center gap-1.5 text-xs min-h-[44px] pointer-fine:sm:min-h-0">
        <input type="checkbox" checked={options[key] ?? fallback} onChange={(e) => setOption(key, e.target.checked)} /> {label}
      </label>
    );
    const hasLyrics = (project?.lyricCues || []).some((cue) => cue?.text?.trim());
    const instrumental = options.instrumental ?? !hasLyrics;
    const suggested = suggestDistrokidGenres(project);
    const fullName = [options.songwriterFirst, options.songwriterLast].map((v) => v?.trim()).filter(Boolean).join(' ') || 'Songwriter legal name';
    const genreSelect = (key, label, suggestion, noneLabel) => field(key, label,
      <select id={idFor(key)} aria-label={label} value={options[key] || ''} onChange={(e) => setOption(key, e.target.value)} className={inputCls}>
        <option value="">{suggestion ? `${suggestion} (from the song's style)` : noneLabel}</option>
        {DISTROKID_GENRES.map((g) => <option key={g} value={g}>{g}</option>)}
      </select>);
    return (
      <div className="space-y-2">
        <p className="text-[11px] text-port-text-muted">Your name, role, language and credits are kept for the next release, on any device.</p>
        <div className="grid @sm:grid-cols-2 gap-2">
          {text('artistName', 'Artist name', account || 'Your artist name')}
          {field('releaseDate', 'Release date (blank = as soon as possible)',
            <input id={idFor('releaseDate')} type="date" aria-label="Release date" value={options.releaseDate || ''} onChange={(e) => setOption('releaseDate', e.target.value)} className={inputCls} />)}
          {text('songwriterFirst', 'Songwriter legal first name', 'First')}
          {text('songwriterLast', 'Songwriter legal last name', 'Last')}
          {field('songwriterRole', 'Songwriter wrote',
            <select id={idFor('songwriterRole')} aria-label="Songwriter wrote" value={options.songwriterRole || (instrumental ? 'music' : 'both')} onChange={(e) => { setOption('songwriterRole', e.target.value); commitOption('songwriterRole', e.target.value); }} className={inputCls}>
              <option value="both">Music and lyrics</option>
              <option value="music">Music</option>
              <option value="lyrics">Lyrics</option>
            </select>)}
          {text('language', 'Language', 'English')}
          {genreSelect('genre', 'Genre', suggested.primary, 'Pick a genre')}
          {genreSelect('secondaryGenre', 'Secondary genre (optional)', suggested.secondary, 'None')}
        </div>
        <div className="flex flex-wrap gap-x-4">
          {check('explicit', 'Explicit lyrics', false)}
          {check('instrumental', 'Instrumental', !hasLyrics)}
          {check('newArtistProfile', 'First release as this artist (new store profiles)', false)}
        </div>
        <div role="group" aria-label="Apple Music credits" className="grid @sm:grid-cols-3 gap-2">
          {text('performerName', 'Apple performer (real name)', fullName === 'Songwriter legal name' ? 'Same as the songwriter' : fullName)}
          {text('performerRole', 'Performer role', 'Other instrument')}
          {text('producerName', 'Apple producer (real name)', fullName === 'Songwriter legal name' ? 'Same as the songwriter' : fullName)}
        </div>
        <div role="group" aria-label="Parts made with AI" className="flex flex-wrap gap-x-4">
          <span className="text-[11px] text-port-text-muted self-center">Made with AI (distributor contribution disclosure):</span>
          {check('aiMusic', 'Music', true)}
          {check('aiVocals', 'All of the audio', true)}
          {check('aiLyrics', 'Lyrics', false)}
        </div>
        <p className="text-[11px] text-port-text-muted">Answer the distributor’s contribution questions truthfully; these are not optional social labels.</p>
      </div>
    );
  }
  if (target === 'x') {
    const portrait = !project.filmVersion && options.xAspect === '9:16';
    const scheduled = new Date(options.xScheduleAt);
    const localTime = toDateTimeInput(options.xScheduleAt);
    const longPost = isLongXPost(options.xFollowup ? options.xFollowupText : kit.copy?.x?.hook);
    return (
      <div className="space-y-2">
        <p className="text-[11px] text-port-text-muted">PortOS does not change X’s media labels. Review the <a className="underline" href="https://help.x.com/en/rules-and-policies/authenticity" target="_blank" rel="noreferrer">authenticity rules</a> before posting.</p>
        {!project.filmVersion && <div className="min-w-0 space-y-1">
          <label className="block" htmlFor={idFor('xAspect')}>X video format</label>
          <select className={inputCls} id={idFor('xAspect')} value={options.xAspect || '16:9'} onChange={e => setOption('xAspect', e.target.value)}>
            <option value="16:9">16:9 · Landscape</option>
            <option value="9:16">9:16 · Vertical</option>
          </select>
        </div>}
        {portrait && (
          <>
            {cutPicker()}
            {fitted}
            {cut && !cut.stale ? (
              <a className="text-port-accent" href={`/data/videos/${encodeURIComponent(cut.filename)}`} target="_blank" rel="noreferrer">Preview {cut.label}</a>
            ) : <p className="text-port-warning">Choose a current 9:16 cut or import one under Vertical video.</p>}
          </>
        )}
        <label className="flex min-h-11 items-center gap-2">
          <input type="checkbox" checked={options.xFollowup === true} onChange={e => setOption('xFollowup', e.target.checked)} />
          Prepare a separate X follow-up
        </label>
        {options.xFollowup ? (
          <div>
            <label htmlFor={idFor('xFollowupText')}>Follow-up caption</label>
            <LimitedTextarea id={idFor('xFollowupText')} rows={4} limit={PUBLISH_X_POST_MAX} className={inputCls}
              value={options.xFollowupText || ''} onChange={e => setOption('xFollowupText', e.target.value)} />
            <XLongPostNotice text={options.xFollowupText} />
          </div>
        ) : (
          <label className="flex min-h-11 items-center gap-2">
            <input type="checkbox" checked={options.singlePost === true} onChange={e => setOption('singlePost', e.target.checked)} />
            Single video post (no replies)
          </label>
        )}
        {options.singlePost || options.xFollowup ? (
          <>
            <div className="min-w-0 space-y-1">
              <label className="block" htmlFor={idFor('xScheduleAt')}>Schedule in X (optional) · {Intl.DateTimeFormat().resolvedOptions().timeZone}</label>
              <input type="datetime-local" id={idFor('xScheduleAt')} className={`${inputCls} min-w-0 max-w-full`} value={localTime}
                onChange={event => {
                  const next = event.target.value;
                  setOption('xScheduleAt', next ? new Date(next).toISOString() : '');
                }} />
            </div>
            <p className="text-port-text-muted">Only the {options.xFollowup ? 'follow-up caption' : 'hook'} and video go to X. No replies or added links.
              {localTime && !longPost && ` Fill draft sets ${formatDateTime(scheduled)}. Review the time and press Schedule in X.`}
            </p>
            {longPost && <p className="text-xs text-port-text-muted">X does not currently schedule longer posts. Leave Schedule empty to fill the complete post for manual publication.</p>}
            {localTime && longPost && <button type="button" className="port-btn port-btn-secondary" onClick={() => setOption('xScheduleAt', '')}>Clear schedule for manual posting</button>}
            {localTime && scheduled.getTime() <= Date.now() && <p className="text-port-warning">Choose a future time or clear it to post manually.</p>}
          </>
        ) : (
          <>
            <p className="text-port-text-muted">Only your hook, story reply, and optional prompt reply are filled. No links or extra replies are added.</p>
            {field('prompt', 'Prompt reply (optional, e.g. the prompt that started it)', <LimitedTextarea id={idFor('prompt')} aria-label="Optional prompt reply" value={options.prompt || ''} rows={3} limit={PUBLISH_X_POST_MAX} onChange={e => setOption('prompt', e.target.value)} className={inputCls} />)}
            <XLongPostNotice text={options.prompt} />
            {/* A frame and a gallery image are one choice: picking either clears the other. */}
            <StoryImagePicker idFor={idFor} thumbnails={kit.thumbnails || []} frame={options.storyImage || ''} galleryFile={options.storyImageFile || ''}
              onFrame={(name) => { setOption('storyImageFile', ''); setOption('storyImage', name); }}
              onGallery={(file) => { setOption('storyImage', ''); setOption('storyImageFile', file); }} />
          </>
        )}
      </div>
    );
  }
  return null;
}

const RECEPTIONS = [['good', 'Good'], ['mixed', 'Mixed'], ['poor', 'Poor']];

/** How a post landed: the director's rating and notes, which feed later copy drafts (#9287). */
function PostFeedback({ idFor, label, post, onSave }) {
  const [notes, setNotes] = useState(post.notes || '');
  return (
    <div className="space-y-1">
      <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label={`How the ${label} post was received`}>
        <span className="text-[11px] text-port-text-muted">Reception</span>
        {RECEPTIONS.map(([value, text]) => (
          <button key={value} type="button" aria-pressed={post.reception === value}
            onClick={() => onSave({ reception: post.reception === value ? null : value })}
            className={`rounded border px-2 py-1 text-[11px] min-h-[44px] pointer-fine:sm:min-h-0 ${post.reception === value ? 'border-port-accent text-port-accent bg-port-accent/10' : 'border-port-border'}`}>
            {text}
          </button>
        ))}
      </div>
      <LimitedTextarea id={idFor('notes')} aria-label={`Notes on the ${label} post`} value={notes} rows={2} limit={2000}
        placeholder="What worked or didn't (feeds the next copy draft)"
        onChange={(e) => setNotes(e.target.value)}
        onBlur={() => { if (notes.trim() !== (post.notes || '')) onSave({ notes: notes.trim() || null }); }}
        className={inputCls} />
    </div>
  );
}

/**
 * Record a post made outside PortOS, so its reception can be tracked too, or
 * mark the platform done without a link (a DistroKid upload has none until the
 * stores go live).
 */
function ManualLink({ idFor, target, label, placeholder, onSave, posted }) {
  const saved = posted?.url || '';
  const [url, setUrl] = useState(saved);
  const link = url.trim();
  const wrongVideo = (target === 'youtube' || target === 'shorts') && link && !isYoutubeVideoUrl(link);
  const valid = /^https?:\/\/\S+$/.test(link) && !wrongVideo && link !== saved;
  return (
    <div className="flex flex-wrap items-center gap-2">
      <input id={idFor('manual-url')} aria-label={`Link to the ${label} post`} value={url} placeholder={placeholder || 'Posted it? Paste the link to the post'}
        onChange={(e) => setUrl(e.target.value)} className={`${inputCls} basis-full sm:basis-auto sm:flex-1 min-w-0`} />
      <button type="button" disabled={!valid} onClick={() => onSave({ url: link }).then((post) => { if (post && !saved) setUrl(''); })}
        className="flex items-center gap-1 border border-port-border disabled:opacity-50 rounded px-2 py-1.5 text-xs min-h-[44px] pointer-fine:sm:min-h-0">
        <LinkIcon size={12} /> {saved ? 'Update link' : 'Record'}
      </button>
      {wrongVideo && <p role="alert" className="basis-full text-xs text-port-warning">Paste a YouTube video link for this post.</p>}
      {!posted && (
        <button type="button" aria-label={`Mark ${label} done`} onClick={() => onSave({ posted: true })}
          className="flex items-center gap-1 border border-port-border rounded px-2 py-1.5 text-xs min-h-[44px] pointer-fine:sm:min-h-0">
          <Check size={12} /> Mark done
        </button>
      )}
    </div>
  );
}

/** Undo a platform's done mark: drops PortOS's record (link, rating, notes), never the post. Behind a confirm. */
function UndoDone({ label, onUndo }) {
  const [confirm, setConfirm] = useState(false);
  return confirm ? (
    <ConfirmButtonPair
      prompt={`Remove PortOS's record of the ${label} post (its link, rating and notes)? The post itself stays up.`}
      confirmText="Not done"
      ariaLabel={`Confirm marking ${label} not done`}
      confirmAriaLabel={`Confirm marking ${label} not done`}
      largeTouchTargets
      onConfirm={() => { setConfirm(false); onUndo(); }}
      onCancel={() => setConfirm(false)}
    />
  ) : (
    <button type="button" onClick={() => setConfirm(true)}
      className="flex items-center gap-1 border border-port-border rounded px-2 py-1.5 text-xs min-h-[44px] pointer-fine:sm:min-h-0">
      <Undo2 size={12} /> Not done…
    </button>
  );
}

/** The DistroKid answers kept in settings, else (older installs) the ones this device remembered. */
function rememberedDistrokid(platform) {
  const kept = platform?.defaults || {};
  return Object.keys(kept).length ? { ...kept } : legacyDistrokid();
}
function legacyDistrokid() {
  const saved = safeReadJsonStorage(SONGWRITER_KEY, {}) || {};
  return Object.fromEntries(Object.entries(LEGACY_REMEMBERED).filter(([, k]) => typeof saved[k] === 'string' && saved[k].trim()).map(([opt, k]) => [opt, saved[k].trim()]));
}

// Whatever the server's payload builder reads: a change to any of it refreshes the preview.
// postOptions is left out because each row's own answers already refresh it through optionsKey.
const kitStamp = (project) => {
  const { postOptions, ...kit } = project?.publishKit || {};
  const cuts = (project?.excerpts || []).map((e) => [e?.id, e?.status, e?.filename, e?.dependencyState?.status]);
  return JSON.stringify([project?.name, project?.renderHistoryId, project?.songTitle, project?.trackId, kit, cuts, project?.nativeRenders]);
};

/** What Fill draft would post for this row, re-read (briefly debounced) when its options or the kit change. */
function usePostPreview({ open, target, options, project, publishing, defaultSongUrl }) {
  const [preview, setPreview] = useState(null);
  const optionsKey = JSON.stringify(options);
  const stamp = kitStamp(project);
  const fillMandatoryChecks = publishing.platforms?.[target]?.fillMandatoryChecks;
  const accountKey = ACCOUNT_OPTION[target];
  const defaultAccount = accountKey && !options[accountKey] ? publishing.platforms?.[target]?.account : undefined;
  useEffect(() => {
    if (!open || !publishing.preview) return undefined;
    let active = true;
    setPreview(null);
    const timer = setTimeout(() => {
      publishing.preview(target, options).then((res) => { if (active) setPreview(res); });
    }, 400);
    return () => { active = false; clearTimeout(timer); };
    // `options` is keyed by its JSON; the hook's functions are stable enough per project.
    // Dependency list is intentionally partial.
  }, [open, target, optionsKey, stamp, project?.id, fillMandatoryChecks, defaultSongUrl, defaultAccount]);
  return preview;
}

/** "What gets posted": every word and file Fill draft will put in the post, or what is still missing. */
function PostPreview({ label, preview, target, project }) {
  if (!preview) return null;
  if (!preview.ready) {
    return <p role="status" className="text-[11px] text-port-warning">Not ready to fill: {preview.problem}</p>;
  }
  return (
    <details className="rounded border border-port-border bg-port-bg/50 p-2 text-[11px]" open>
      <summary className="cursor-pointer font-medium min-h-[44px] pointer-fine:sm:min-h-0 flex items-center">What gets posted to {label}</summary>
      <dl className="mt-1 space-y-1">
        {(preview.parts || []).map(({ label: rowLabel, text }, i) => (
          <div key={`${rowLabel}-${i}`}>
            <dt className="text-port-text-muted">{rowLabel}</dt>
            <dd className="min-w-0 break-words whitespace-pre-wrap">{text}</dd>
          </div>
        ))}
      </dl>
      {target !== 'distrokid' && <EditorialPreflight key={JSON.stringify([preview.parts, project?.renderHistoryId, project?.publishKit?.notes])} project={project} />}
    </details>
  );
}

// A local editorial aid, not another approval. No completion state is sent to the server.
function EditorialPreflight({ project }) {
  const notes = project?.publishKit?.notes;
  const items = project?.makingOfStory?.items || [];
  const sourceNotes = items.filter(item => typeof item?.note === 'string' && item.note.trim()).slice(0, 5);
  return (
    <details className="mt-2 border-t border-port-border pt-2 space-y-1.5">
      <summary className="cursor-pointer font-medium min-h-[44px] pointer-fine:sm:min-h-0 flex items-center">Editorial preflight (optional)</summary>
      <p className="text-port-text-muted">Review the exact draft above and its selected media. These checks are for your judgment; they never block filling a draft.</p>
      <fieldset className="space-y-1">
        <legend className="sr-only">Editorial checks</legend>
        {[
          'Opening visual: if there is media, inspect the actual first frame and first moments at the posting aspect ratio. Is the subject clear even without sound?',
          'Specificity: does the opening line say something concrete and true about this work, rather than relying on a generic hook or an exaggerated claim?',
          'Evidence: verify numbers, techniques, tools and claims against the project records or first-hand knowledge. Remove unsupported assertions.',
          'Audience: is there a reason for someone beyond the AI community to care, without losing the intended audience or artistic voice?',
          'Usefulness: does the post offer something worth watching, learning, discussing or sharing? Does the media deliver on what the text promises?',
        ].map((check) => <label key={check} className="flex items-start gap-2 min-h-[44px] pointer-fine:sm:min-h-0"><input type="checkbox" className="mt-0.5 shrink-0" /> <span>{check}</span></label>)}
      </fieldset>
      <p className="text-port-text-muted">Source material to consult: {items.length ? `${formatCount(items.length)} making-of item${items.length === 1 ? '' : 's'} in this project` : 'no making-of items recorded here'}. These are references, not proof of any claim.</p>
      {typeof notes === 'string' && notes.trim() && <details><summary className="cursor-pointer min-h-[44px] pointer-fine:sm:min-h-0">Your release-copy source notes</summary><p className="whitespace-pre-wrap break-words">{notes}</p></details>}
      {sourceNotes.length > 0 && <details>
        <summary className="cursor-pointer min-h-[44px] pointer-fine:sm:min-h-0">Recorded making-of notes (up to five)</summary>
        <dl className="space-y-1">{sourceNotes.map(item => <div key={item.id}>
          <dt className="font-medium">{item.label || 'Making-of item'}</dt>
          <dd className="whitespace-pre-wrap break-words">{item.note}</dd>
        </div>)}</dl>
      </details>}
      <p className="text-port-text-muted">Edit release copy or choose another cut if needed. Nothing is automatically rewritten or posted.</p>
    </details>
  );
}

const STATUS = { posted: ['Done', 'bg-port-success/15 text-port-success border-port-success/60 font-medium'], draft: ['Draft open', 'text-port-warning border-port-warning/40'], none: ['To do', 'text-port-text-muted border-port-border'] };

function TargetRow({ verticalRows, project, kit, entry, publishing, excerpts, sourceSongUrl, copySaving, children }) {
  const { target, label, note, linkPlaceholder } = entry;
  const idFor = (key) => `mv-post-${project.id}-${target}-${key}`;
  const [options, setOptions] = useState(() => {
    // What the director saved on this row wins over every prefill below.
    const saved = kit.postOptions?.[target] || {};
    if (target === 'distrokid') {
      // A song whose lyrics an LLM wrote in the autonomous run discloses AI lyrics by default.
      return { songwriterFirst: '', songwriterLast: '', ...rememberedDistrokid(publishing.platforms?.distrokid), aiLyrics: !!project?.autonomousRun?.output?.lyrics, ...saved };
    }
    return { ...saved };
  });
  // Every answer saves with the project as it is edited (briefly debounced, and at once
  // when a field is left or the row goes away), so a reload or another tab shows it again.
  const dirty = useRef(false);
  const optionsRef = useRef(options);
  optionsRef.current = options;
  // Read pending edits too, including answers still inside the row's save debounce.
  useEffect(() => {
    if (!VERTICAL_TARGETS.includes(target)) return undefined;
    const rows = verticalRows.current;
    rows.set(target, { optionsRef, setOptions, dirty });
    return () => { rows.delete(target); };
  }, [target, verticalRows]);
  const publishingRef = useRef(publishing);
  publishingRef.current = publishing;
  const projectId = project.id;
  const flushOptions = () => {
    if (!dirty.current) return;
    dirty.current = false;
    const answers = Object.fromEntries(Object.entries(optionsRef.current).filter(([, v]) => v !== '' && v != null));
    const saving = publishingRef.current.savePostOptions?.(projectId, target, answers);
    saving?.then((ok) => { if (!ok) dirty.current = true; });
  };
  const optionsKey = JSON.stringify(options);
  useEffect(() => {
    if (!dirty.current) return undefined;
    const timer = setTimeout(flushOptions, 600);
    return () => clearTimeout(timer);
    // Keyed by the options' JSON; flushOptions reads the latest through refs.
    // Dependency list is intentionally partial.
  }, [optionsKey]);
  // Leaving a field saves at once, but only after its change has rendered: a select that
  // sets and commits in one event would otherwise save the previous value.
  const [flushTick, setFlushTick] = useState(0);
  useEffect(() => { if (flushTick) flushOptions(); }, [flushTick]);
  // Dependency list is intentionally partial: flush once, as the row unmounts.
  useEffect(() => () => flushOptions(), []);
  const setOption = (key, value) => { dirty.current = true; setOptions((prev) => ({ ...prev, [key]: value })); };
  // Keep an answer that repeats across releases (or the account it names) in settings when the director leaves the field.
  const commitOption = (key, raw) => {
    if (dirty.current) setFlushTick((n) => n + 1);
    const value = typeof raw === 'string' ? raw.trim() : raw;
    if (key === 'songUrl' && !value) {
      setOptions(({ songUrl: _songUrl, ...rest }) => rest);
      return;
    }
    const platform = publishing.platforms?.[target] || {};
    if (ACCOUNT_OPTION[target] === key) {
      if (value && value !== (platform.account || '')) publishing.setPlatform(target, { account: value });
      return;
    }
    if (!REMEMBERED_OPTIONS[target]?.includes(key) || value === (platform.defaults?.[key] || '')) return;
    publishing.setPlatform(target, { defaults: { [key]: value || null } });
  };
  // A device that remembered answers before settings kept them hands them over once.
  useEffect(() => {
    if (target !== 'distrokid' || !publishing.platforms?.distrokid) return;
    const kept = publishing.platforms.distrokid.defaults || {};
    if (Object.keys(kept).length) return;
    const legacy = legacyDistrokid();
    if (!Object.keys(legacy).length) return;
    publishing.setPlatform('distrokid', { defaults: legacy }).then((saved) => { if (saved) safeRemoveStorage(SONGWRITER_KEY); });
    // Once the platforms have loaded (rows only render after that, since they
    // come from enabledTargets); the settings answer wins from then on.
    // Dependency list is intentionally partial.
  }, [target, !!publishing.platforms?.distrokid]);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const [confirmAgain, setConfirmAgain] = useState(false);
  const [confirmNewReceipt, setConfirmNewReceipt] = useState(false);
  const draft = publishing.drafts[target];
  // A Suno share link the draft followed: show the song page it opened instead.
  const draftSongUrl = draft?.songUrl;
  useEffect(() => {
    if (!draftSongUrl) return;
    setOptions((prev) => {
      if (!prev.songUrl || prev.songUrl === draftSongUrl) return prev;
      dirty.current = true;
      return { ...prev, songUrl: draftSongUrl };
    });
  }, [draftSongUrl]);
  // A done platform folds to its header so the ones still to do are easy to reach.
  const [open, setOpen] = useState(() => !hasPublishReceipt(kit.posts?.[target]));
  // ...and folds as soon as it is posted or marked done while the page is open.
  const isPosted = hasPublishReceipt(kit.posts?.[target]);
  const wasPosted = useRef(isPosted);
  useEffect(() => {
    if (isPosted && !wasPosted.current) setOpen(false);
    wasPosted.current = isPosted;
  }, [isPosted]);
  const [savingChecks, setSavingChecks] = useState(false);
  const [checksError, setChecksError] = useState(false);
  const busy = savingChecks ? 'settings' : publishing.busy[target];
  const error = publishing.errors[target];
  const posted = isPosted ? kit.posts?.[target] : null;
  const flairs = draft?.summary?.flairs;
  const account = publishing.platforms?.[target]?.account;
  let status = posted ? 'posted' : draft ? 'draft' : 'none';
  const Chevron = open ? ChevronDown : ChevronRight;
  const clean = Object.fromEntries(Object.entries(options).filter(([, v]) => v !== '' && v != null));
  if (project.filmVersion && nativeTargetUsesVideo(target, clean)) clean.releaseRenderId = options.releaseRenderId || '';
  if (target === 'x') {
    if (clean.xFollowup) clean.singlePost = true;
    else delete clean.xFollowupText;
    if (!clean.singlePost) delete clean.xScheduleAt;
    if (clean.xAspect !== '9:16') delete clean.cutId;
  }
  const xCut = target === 'x' && clean.xAspect === '9:16' ? postedCut(verticalCutChoices(project), clean.cutId) : null;
  const xIncomplete = target === 'x' && ((!project.filmVersion && !clean.releaseRenderId && clean.xAspect === '9:16' && (!xCut || xCut.stale)) || (clean.xFollowup && !clean.xFollowupText?.trim()));
  const fill = (extra) => publishing.prepare(target, { ...clean, ...extra });
  // A release-copy save still in flight would leave the browser draft filled from the stale server copy.
  const missingNative = !!project.filmVersion && nativeTargetUsesVideo(target, clean) && !nativeRenderForTarget(project, target, clean);
  const selectedNative = project.filmVersion ? nativeRenderForTarget(project, target, clean) : null;
  const previousReceipt = !!(posted && project.filmVersion && nativeTargetUsesVideo(target, clean)
    && (!selectedNative || (posted.preparedRender?.renderHistoryId ?? project.renderHistoryId) !== selectedNative.renderHistoryId));
  if (previousReceipt) status = draft ? 'draft' : 'none';
  const record = body => publishing.recordPost(target, { ...body, ...(selectedNative && (body.url || body.posted) && { releaseRenderId: selectedNative.renderHistoryId }) });

  const xLongScheduled = target === 'x' && !!clean.xScheduleAt && isLongXPost(clean.xFollowup ? clean.xFollowupText : kit.copy?.x?.hook);
  const fillBlocked = missingNative || !!busy || xIncomplete || !!copySaving || xLongScheduled || (!!clean.xScheduleAt && !(Date.parse(clean.xScheduleAt) > Date.now()));
  // A linked take is a live fallback, not a saved answer. Only send explicit edits;
  // preview and fill both resolve the current master again on the server.
  const defaultSongUrl = target === 'suno' || target === 'sunoHook'
    ? releaseLinkUrl(kit, 'suno') || sourceSongUrl : undefined;
  const preview = usePostPreview({ open, target, options: clean, project, publishing, defaultSongUrl });

  return (
    <li id={publishRowAnchor(target)} data-fold className="@container min-w-0 space-y-2 [overflow-wrap:anywhere] scroll-mt-[calc(var(--mv-header-h,0px)+1rem)]">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 grow basis-40">
          <h4 className="text-xs font-medium">
            <button type="button" data-fold-toggle aria-expanded={open} aria-controls={open ? idFor('body') : undefined} onClick={() => setOpen(!open)}
              aria-label={children ? `${label} posting · ${STATUS[status][0]}` : undefined}
              className="flex max-w-full items-center gap-1 min-h-[44px] text-left pointer-fine:sm:min-h-0">
              <Chevron size={13} className="shrink-0" />
              <span className="min-w-0 [overflow-wrap:anywhere]">{children ? 'Posting' : label}{!children && account && <span className="font-normal text-port-text-muted"> as {entry.accountPlaceholder ? '' : '@'}{account}</span>}</span>
              <span className={`ml-1 shrink-0 inline-flex items-center gap-0.5 rounded border px-1 text-[10px] ${status === 'posted' ? '' : 'font-normal'} ${STATUS[status][1]}`}>{status === 'posted' && <Check size={10} aria-hidden="true" />}{STATUS[status][0]}</span>
            </button>
          </h4>
          {open && <div className="text-[11px] text-port-text-muted">{target === 'x' ? `${project.filmVersion && selectedNative ? `${selectedNative.width}×${selectedNative.height}` : clean.xAspect || '16:9'} video · ${clean.singlePost ? 'Single post' : 'Thread'}` : note}</div>}
          {posted?.url && (
            <a href={posted.url} target="_blank" rel="noreferrer" className="text-[11px] text-port-accent flex items-center gap-1 break-all">
              <ExternalLink size={11} /> {previousReceipt ? 'Earlier format posted' : 'Posted'} {posted.postedAt ? formatDateTime(posted.postedAt) : ''}: {posted.url}
            </a>
          )}
          {posted && !posted.url && (
            <div className="text-[11px] text-port-text-muted flex items-center gap-1"><Check size={11} /> Marked done {posted.postedAt ? formatDateTime(posted.postedAt) : ''}</div>
          )}
        </div>
        {/* Already posted: a second draft would repeat the post, so it takes a confirm (and the server refuses without `again`). */}
        {!open ? null : posted && !draft ? (
          confirmAgain ? (
            <ConfirmButtonPair
              prompt={`Already posted to ${label}. Fill another draft?`}
              confirmText="Post again"
              ariaLabel={`Confirm posting to ${label} again`}
              confirmAriaLabel={`Confirm posting to ${label} again`}
              largeTouchTargets
              busy={fillBlocked}
              onConfirm={() => { setConfirmAgain(false); fill({ again: true }); }}
              onCancel={() => setConfirmAgain(false)}
            />
          ) : (
            <button type="button" onClick={() => setConfirmAgain(true)} disabled={fillBlocked}
              className="flex items-center gap-1 border border-port-border disabled:opacity-50 rounded px-2 py-1.5 text-xs min-h-[44px] pointer-fine:sm:min-h-0">
              {busy === 'prepare' ? 'Filling…' : clean.xFollowup ? 'Fill follow-up…' : 'Post again…'}
            </button>
          )
        ) : (
          <button type="button" onClick={() => fill(posted ? { again: true } : {})} disabled={fillBlocked}
            title={copySaving ? 'Saving your release copy first' : undefined}
            className="port-btn port-btn-tint flex items-center gap-1 disabled:opacity-50 rounded px-2 py-1.5 text-xs min-h-[44px] pointer-fine:sm:min-h-0">
            {target === 'substackNotes' ? (busy === 'prepare' ? 'Opening…' : 'Open Note composer') : (busy === 'prepare' ? 'Filling…' : (draft ? 'Fill again' : 'Fill draft'))}
          </button>
        )}
        {!children && publishing.setTargetSkipped && (
          <button type="button" onClick={() => publishing.setTargetSkipped(target, true)} disabled={!!busy}
            className="text-xs text-port-text-muted hover:text-port-text disabled:opacity-50 px-1.5 py-1 min-h-[44px] pointer-fine:sm:min-h-0">
            Skip for this release
          </button>
        )}
      </div>
      {open && <div id={idFor('body')} className="space-y-2">
      {!(target === 'x' && options.xFollowup) && children?.(options)}
      {posted && (
        <>
          {previousReceipt && <p className="text-port-warning text-xs">This receipt is for another render. Its link stays saved; posting this selection requires confirmation.</p>}

          {posted.preparedRender && <p className="text-xs text-port-text-muted">Prepared video: {nativeRenderLabel(posted.preparedRender)} · {posted.preparedRender.source.filename}</p>}
          <PostFeedback key={`feedback-${posted.url || 'post'}`} idFor={idFor} label={label} post={posted} onSave={record} />
          {previousReceipt ? (!missingNative && (confirmNewReceipt
            ? <><p className="text-xs">Record a new receipt for the selected format. The earlier record stays in history.</p>
              <ManualLink key={`new-${selectedNative?.renderHistoryId}`} target={target} idFor={idFor} label={label} placeholder={linkPlaceholder} onSave={body => record(body).then(result => { if (result) setConfirmNewReceipt(false); return result; })} />
              <button type="button" className="port-btn port-btn-secondary" onClick={() => setConfirmNewReceipt(false)}>Cancel</button></>
            : <button type="button" className="port-btn port-btn-secondary" onClick={() => setConfirmNewReceipt(true)}>Record new format…</button>))
            : <><ManualLink key={`link-${posted.url || 'empty'}`} posted={posted} target={target} idFor={idFor} label={label} placeholder={linkPlaceholder} onSave={record} />
              <UndoDone label={label} onUndo={() => publishing.removePost?.(target)} /></>}
        </>
      )}
      {project.filmVersion && (kit.postHistory || []).filter(item => item.target === target).map(({ receipt }, index) => (
        <p key={index} className="text-xs text-port-text-muted">Earlier post: {receipt.url ? <a href={receipt.url} target="_blank" rel="noreferrer" className="text-port-accent">{receipt.url}</a> : 'Marked done'}{receipt.preparedRender && <span> · {nativeRenderLabel(receipt.preparedRender)}</span>}</p>
      ))}
      {project?.filmVersion && nativeTargetUsesVideo(target, options) && (
        <NativeDestinationPicker project={project} target={target} options={options} setOption={setOption} idFor={idFor} />
      )}
      <TargetOptions target={target} kit={kit} project={project} options={options} setOption={setOption} commitOption={commitOption} flairs={flairs} idFor={idFor} account={account} excerpts={excerpts} defaultSongUrl={defaultSongUrl} />
      {target === 'distrokid' && (
        <div className="rounded border border-port-border p-2">
          <label htmlFor={idFor('fillMandatoryChecks')} className="flex min-h-11 items-center gap-2 text-xs">
            <input id={idFor('fillMandatoryChecks')} type="checkbox" disabled={!!busy}
              checked={publishing.platforms?.distrokid?.fillMandatoryChecks === true}
              onChange={async (event) => {
                setSavingChecks(true);
                setChecksError(false);
                try { setChecksError(!await publishing.setPlatform(target, { fillMandatoryChecks: event.target.checked })); }
                finally { setSavingChecks(false); }
              }} />
            Fill the five mandatory DistroKid checkboxes
          </label>
          {checksError && <p role="alert" className="text-xs text-port-error">Could not save the checkbox setting. Check the selection and try again.</p>}
          <p className="text-[11px] text-port-text-muted">Saved for future drafts. Covers YouTube Music when selected, promotion services, recording rights, artist names and the Distribution Agreement. Review these before uploading.</p>
        </div>
      )}
      <PostPreview label={label} preview={preview} target={target} project={project} />
      {!posted && !missingNative && <ManualLink target={target} idFor={idFor} label={label} placeholder={linkPlaceholder} onSave={record} />}
      {busy === 'prepare' && (
        <p role="status" className="text-[11px] text-port-text-muted">{publishing.progress?.[target] || 'Filling in the PortOS Browser…'}</p>
      )}
      {error && (
        <div role="alert" className="text-[11px] text-port-error space-y-0.5">
          <div className="flex items-center gap-1">{error.code === 'PUBLISH_LOGIN_REQUIRED' && <LogIn size={11} />}{error.message}</div>
          {error.url && <div className="text-port-text-muted break-all">Sign-in page: {error.url}</div>}
          <OpenTabLink path={error.livePath} />
          {/* A failed fill may leave a draft or upload on the platform. Retrying requires a deliberate separate click. */}
          {error.code === 'PUBLISH_PARTIAL_FILL' && (
            <button type="button" onClick={() => fill({ uploadAgain: true })} disabled={fillBlocked}
              className="mt-1 border border-port-border disabled:opacity-50 rounded px-2 py-1.5 text-xs text-port-text min-h-[44px] pointer-fine:sm:min-h-0">
              {error.uploaded === false ? 'Create another draft anyway' : 'Upload again anyway'}
            </button>
          )}
        </div>
      )}
      {draft && (
        <div className="space-y-2">
          {draft.state === 'closed' && <p role="status" className="text-[11px] text-port-warning">Tab closed — Fill again</p>}
          {draft.state !== 'closed' && draft.screenshot && <img src={draft.screenshot} alt={`${label} draft as filled`} className="w-full rounded border border-port-border" />}
          {draft.state !== 'closed' && <dl className="grid grid-cols-[auto_1fr] gap-x-2 gap-y-0.5 text-[11px]">
            {summaryRows(draft.summary).map(([k, v]) => (
              <div key={k} className="contents"><dt className="text-port-text-muted">{k}</dt><dd className="min-w-0 break-words whitespace-pre-wrap">{v}</dd></div>
            ))}
          </dl>}
          {target === 'substackNotes' && draft.state !== 'closed' && <div className="flex flex-wrap gap-2">
            {draft.summary?.note && <button type="button" onClick={() => copyToClipboard(draft.summary.note)} className="border border-port-border rounded px-2 py-1.5 text-xs min-h-[44px] pointer-fine:sm:min-h-0">Copy note</button>}
            {draft.summary?.['File to attach'] && <button type="button" onClick={() => copyToClipboard(draft.summary['File to attach'])} className="border border-port-border rounded px-2 py-1.5 text-xs min-h-[44px] pointer-fine:sm:min-h-0">Copy video file path</button>}
          </div>}
          {confirmDiscard ? (
            <ConfirmButtonPair
              prompt="Discard this draft?"
              confirmText="Discard"
              ariaLabel={`Confirm discard ${label} draft`}
              confirmAriaLabel={`Confirm discard ${label} draft`}
              largeTouchTargets
              busy={!!busy}
              onConfirm={() => { setConfirmDiscard(false); publishing.discard(target); }}
              onCancel={() => setConfirmDiscard(false)}
            />
          ) : (
            <button type="button" onClick={() => setConfirmDiscard(true)} disabled={!!busy}
              className="flex items-center gap-1 border border-port-border disabled:opacity-50 rounded px-2 py-1.5 text-xs min-h-[44px] pointer-fine:sm:min-h-0">
              <XIcon size={13} /> Discard
            </button>
          )}
        </div>
      )}
      </div>}
    </li>
  );
}

function SharedVertical({ project, publishing, entries, rows, busy, setBusy }) {
  const [choice, setChoice] = useState('');
  const [notice, setNotice] = useState('');
  const cuts = verticalCutChoices(project).filter(c => !c.stale).reverse();
  const selected = cuts.find(c => c.id === choice);
  const lengths = fullEditLengths(project);
  const canUpload = project.id.startsWith('mv-') && project.audioAnalysis?.durationSec > 0 && publishing.uploadVertical;
  const xOnly = !entries.length && publishing.enabledTargets?.includes('x') && canUpload;
  if ((!entries.length && !xOnly) || (!cuts.length && !canUpload)) return null;
  const apply = async () => {
    const answers = {};
    for (const { target } of entries) {
      const row = rows.current.get(target);
      if (!row) return;
      answers[target] = { ...row.optionsRef.current, cutId: selected.id };
    }
    setBusy(true);
    // This request includes unflushed answers. A pending debounce must not restore the old cut.
    for (const { target } of entries) rows.current.get(target).dirty.current = false;
    const saved = await publishing.saveDestinations(project.id, answers);
    for (const { target } of entries) {
      const row = rows.current.get(target);
      if (!row) continue;
      if (saved) row.setOptions(answers[target]);
      else row.dirty.current = true;
    }
    setNotice(saved ? 'Saved for the next fills. Existing drafts stay unchanged.' : 'Could not save the cut. Try again.');
    setBusy(false);
  };
  const upload = async e => {
    const file = e.target.files?.[0];
    if (!file) return;
    e.target.value = '';
    setBusy(true);
    setNotice('Importing vertical edit…');
    const id = await publishing.uploadVertical(file);
    setChoice(id || '');
    setNotice(id ? (xOnly ? 'Imported. Choose 9:16 under X video format.' : 'Imported. Apply to pin this edit for future fills.') : 'Import failed. Check the file and try again.');
    setBusy(false);
  };
  return (
    <div className="min-w-0 space-y-2 rounded-lg border border-port-border bg-port-card p-3 text-xs">
      <h3 className="text-sm font-semibold">Vertical video · 9:16</h3>
      {xOnly ? <p>Select the imported cut under X video format.</p> :
        <p>Use one cut for {entries.map(e => e.label).join(', ')}. You can still change each destination separately.</p>}
      {canUpload && (
        <label className="block text-port-text-muted">Import full edit · 9:16 MP4 with audio, {lengths.videoSec
          ? `the whole video ${fmtSec(lengths.videoSec)}, or the song alone ${fmtSec(lengths.songSec)}`
          : `same length as the song (${fmtSec(lengths.songSec)})`}
          <input type="file" disabled={busy} accept="video/mp4" className="block max-w-full py-2" onChange={upload} />
        </label>
      )}
      {!xOnly && cuts.length > 0 && (
        <div className="flex flex-wrap items-center gap-2">
          <select aria-label="Shared vertical cut" className={`${inputCls} max-w-full sm:flex-1`} value={selected?.id || ''} onChange={e => { setChoice(e.target.value); setNotice(''); }}>
            <option value="">Choose a cut…</option>
            {cuts.map(c => <option key={c.id} value={c.id}>{cutCoverage(c, lengths)}{c.label}</option>)}
          </select>
          {selected && <a href={`/data/videos/${encodeURIComponent(selected.filename)}`} target="_blank" rel="noreferrer" className="text-port-accent">Preview cut</a>}
          <button type="button" className="port-btn port-btn-secondary" disabled={!selected || busy} onClick={apply}>Apply to destinations</button>
        </div>
      )}
      {notice && <p role="status">{notice}</p>}
    </div>
  );
}

/**
 * Posting (#9282): each platform's post is filled in the PortOS Browser (in
 * a new tab, with the director's signed-in sessions) and shown back here as
 * a screenshot and summary. Publication is performed manually on the platform.
 */
export default function PublishPostingPanel(props) {
  return <PostingPanel key={props.project?.id} {...props} />;
}

function PostingPanel({ project, publishing, excerpts = null, copySaving = false, children }) {
  const kit = project?.publishKit || {};
  // Only the platforms the director turned on (#9287), in posting order.
  const targets = PUBLISH_TARGETS.filter((entry) => publishing.enabledTargets?.includes(entry.target));
  const needsSong = kit.builtAt && targets.some(({ target }) => target === 'suno' || target === 'sunoHook');
  const { track } = useTrackRecord(needsSong ? project.trackId : null);
  const sourceSongUrl = activeTrackSunoUrl(track);
  const verticalRows = useRef(new Map());
  const [busy, setBusy] = useState(false);
  const entries = targets.filter(({ target }) => VERTICAL_TARGETS.includes(target) && !hasPublishReceipt(kit.posts?.[target]));
  const renderPost = (entry, copy) => (
    <TargetRow verticalRows={verticalRows} key={`${project.id}-${entry.target}`} project={project} kit={kit} entry={entry} publishing={publishing}
      excerpts={excerpts} sourceSongUrl={sourceSongUrl} copySaving={copySaving}>{copy}</TargetRow>
  );
  const shared = kit.builtAt && publishing.saveDestinations && (
    <SharedVertical project={project} publishing={publishing} entries={entries} rows={verticalRows} busy={busy || copySaving} setBusy={setBusy} />
  );
  if (children) return (
    <fieldset disabled={busy} className="min-w-0 space-y-3">
      {shared}
      {/* Keep the destination board mounted across the first kit build so
          local artwork edits and its existing controls are not remounted. */}
      {children(kit.builtAt ? renderPost : null)}
    </fieldset>
  );
  if (!kit.builtAt) return null;
  const done = targets.filter(({ target }) => hasPublishReceipt(kit.posts?.[target])).length;
  return (
    <PublishCard projectId={project.id} cardId="posting" label="Publish manually" icon={ExternalLink}
      summary={targets.length ? `${done} of ${targets.length} done` : ''} defaultOpen={!targets.length || done < targets.length}>
      {shared}
      <p className="text-port-text-muted">Each platform shows what gets posted. Fill draft opens a tab in the PortOS Browser on the computer running PortOS (sign in there first), fills the post and shows a screenshot here. You press Post there. Then paste the post&apos;s link and press Record, or press Mark done when there is no link yet.</p>
      {publishing.draftsError && <ListLoadError what="the drafts already filled" error={publishing.draftsError} onRetry={publishing.retryDrafts} />}
      {!targets.length && publishing.enabledTargets && <p className="text-port-text-muted">Turn on the platforms you use under Release destinations to prepare drafts. Final publication happens on each platform.</p>}
      <ul className="space-y-2">
        {targets.map(entry => renderPost(entry))}
      </ul>
      {(() => {
        const skippedSet = new Set(publishing.skippedTargets || kit.skippedTargets || []);
        const skippedEntries = PUBLISH_TARGETS.filter(({ target }) => skippedSet.has(target) && publishing.platforms?.[target]?.enabled !== false);
        if (!skippedEntries.length) return null;
        return (
          <p className="text-xs text-port-text-muted pt-1">
            Skipped for this release:{' '}
            {skippedEntries.map(({ target, label }, i) => (
              <span key={target}>
                {i > 0 && ', '}
                {label}
                {publishing.setTargetSkipped && (
                  <> (<button type="button" onClick={() => publishing.setTargetSkipped(target, false)} className="text-port-accent hover:underline">Undo</button>)</>
                )}
              </span>
            ))}
          </p>
        );
      })()}
    </PublishCard>
  );
}
