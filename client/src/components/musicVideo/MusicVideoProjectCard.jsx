import { useState, useEffect, useRef } from 'react';
import { ExternalLink, Film, Play, Music, Sparkles, Copy, Trash2, ArrowUpRight, ChevronLeft, ChevronRight, ListTodo, Pencil } from '../icons';
import MediaImage from '../MediaImage.jsx';
import ScenePreview from '../creative-director/ScenePreview.jsx';
import VideoArtifactThumbnail from './VideoArtifactThumbnail.jsx';
import AddToThreadButton from '../threads/AddToThreadButton.jsx';
import InlineConfirmRow from '../ui/InlineConfirmRow.jsx';
import ProjectCard from '../ui/ProjectCard.jsx';
import ThreadNextStepLine from '../threads/ThreadNextStepLine.jsx';
import { threadRefUrl } from '../../lib/threadRefKinds.js';
import { isHttpUrl } from '../../lib/urlNormalize.js';
import { formatUsd, plural } from '../../lib/formatters.js';
import { selectMusicVideoPreview } from '../../lib/musicVideoPreview.js';
import { useVideoFileSrc } from '../../hooks/useVideoFileSrc.js';
import Pill from '../ui/Pill';
import { jobStatusTone } from '../../lib/jobStatusTone.js';
import { projectRunPill } from '../../lib/musicVideoProjectList.js';
import { deriveStages, projectSpend, projectShotSummary, MUSIC_VIDEO_STAGES } from '../../lib/musicVideoStages.js';

// `analyzed` and `ready` are project stages rather than job states, so they carry their own tone here.
const STAGE_TONES = { analyzed: 'accent', ready: 'accent' };

const PILL_TONES = {
  warn: 'bg-port-warning/30 text-port-warning',
  ok: 'bg-port-success/30 text-port-success',
  muted: 'bg-port-accent/30 text-port-accent',
};

export default function MusicVideoProjectCard({
  project,
  trackLabel,
  trackLinkable = false,
  universeNames = null,
  onSelect,
  onReview,
  onClone,
  isConfirmingDelete = false,
  onRequestDelete,
  onConfirmDelete,
  onCancelDelete,
  cloning = false,
  versionCount = 1,
  versionIndex = 0,
  onVersionStep,
  onRename,
  thread = null,
}) {
  // The index loads bounded summaries (#10169) that carry these derived values; a
  // full record (just created or forked) still derives them from its own fields.
  const preview = project.preview || selectMusicVideoPreview(project);
  const [draftMedia, setDraftMedia] = useState(null);
  const [threadPickerOpen, setThreadPickerOpen] = useState(false);
  const menuRef = useRef(null);
  const importedDraft = preview.source === 'animatic';
  const reviewLabel = importedDraft ? 'Review draft' : preview.source === 'final' ? 'Review video' : null;
  // Plain clicks go through the page's selectProject (the URL and its guards); modified clicks and
  // middle-click keep the browser's own link behaviour and open a new tab.
  const openProject = (event) => {
    if (!onSelect || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    onSelect();
  };

  const pill = resolveProjectRunPill(project);
  // A summary carries releaseUrl; a full record reads the Publish kit link. Only a completed project offers it.
  const releaseLink = project.releaseUrl ?? project.publishKit?.links?.youtube;
  const releaseUrl = (project.isCompleted ?? project.status === 'complete') && isHttpUrl(releaseLink) ? releaseLink : null;
  const universeId = project.concept?.universeId;
  // Only a loaded universe list can say a universe exists.
  const hasUniverse = Boolean(universeId && universeNames?.get(universeId));
  const menuItems = [
    onRename && { id: 'rename', label: 'Rename', icon: Pencil, onSelect: onRename },
    reviewLabel && onReview && { id: 'review', label: reviewLabel, icon: ArrowUpRight, onSelect: onReview },
    releaseUrl && { id: 'watch', label: 'Watch', icon: ExternalLink, href: releaseUrl, external: true },
    trackLinkable && { id: 'song', label: 'Open song', icon: Music, to: `/music/tracks/${encodeURIComponent(project.trackId)}` },
    hasUniverse && { id: 'universe', label: 'Open universe', icon: Sparkles, to: threadRefUrl('universe', universeId) },
    { id: 'fork', label: cloning ? 'Forking…' : 'Fork', icon: Copy, disabled: cloning, onSelect: () => onClone?.() },
    { id: 'thread', label: 'Add to thread', icon: ListTodo, onSelect: () => setThreadPickerOpen(true) },
    project.libraryArchived === true && { id: 'delete', label: 'Delete', icon: Trash2, tone: 'danger', onSelect: onRequestDelete },
  ].filter(Boolean);

  return (
    <>
      <ProjectCard
        data-testid={`mv-project-card-${project.id}`}
        to={`/music-video/${encodeURIComponent(project.id)}`}
        linkProps={{ onClick: openProject }}
        title={project.name}
        cover={<MusicVideoCardCover name={project.name} preview={preview} importedDraft={importedDraft} onDraftMediaChange={setDraftMedia} />}
        meta={
          <>
            {versionCount > 1 ? (
              <span className="flex shrink-0 items-center gap-0.5 font-mono" data-testid={`mv-version-switcher-${project.id}`}>
                <button
                  type="button"
                  onClick={() => onVersionStep?.(1)}
                  disabled={versionIndex >= versionCount - 1}
                  aria-label={`Older version of ${project.name}`}
                  className="port-hit-target-24 pointer-coarse:min-h-11 pointer-coarse:min-w-11 disabled:opacity-30"
                ><ChevronLeft size={12} aria-hidden="true" /></button>
                <span>v{project.version || 1} of {versionCount}</span>
                <button
                  type="button"
                  onClick={() => onVersionStep?.(-1)}
                  disabled={versionIndex <= 0}
                  aria-label={`Newer version of ${project.name}`}
                  className="port-hit-target-24 pointer-coarse:min-h-11 pointer-coarse:min-w-11 disabled:opacity-30"
                ><ChevronRight size={12} aria-hidden="true" /></button>
              </span>
            ) : (
              <span className="shrink-0 font-mono">v{project.version || 1}</span>
            )}
            <MusicVideoCardFacts project={project} trackLabel={trackLabel} />
          </>
        }
        pill={
          <>
            {pill && (
              <span data-testid={`mv-run-pill-${project.id}`} className={`text-[10px] font-medium px-2 py-0.5 rounded ${PILL_TONES[pill.tone]}`}>
                {pill.label}
              </span>
            )}
            <Pill size="xs" bordered={false} className="font-medium" tone={preview.stale ? jobStatusTone('stale') : STAGE_TONES[project.status] || jobStatusTone(project.status)}>
              {resolveProjectStatusLabel(project.status, preview, draftMedia)}
            </Pill>
          </>
        }
        menu={menuItems}
        menuRef={menuRef}
        confirm={isConfirmingDelete && project.libraryArchived === true ? (
          <InlineConfirmRow
            variant="separator"
            question={`Delete "${project.name}"?`}
            onConfirm={onConfirmDelete}
            onCancel={onCancelDelete}
            autoFocus
          />
        ) : null}
      >
        {project.songAudioChange || thread ? (
          <>
            {project.songAudioChange && <p className="text-port-warning">The song audio was replaced. Check the timing in the Song step.</p>}
            {thread && <ThreadNextStepLine thread={thread} />}
          </>
        ) : null}
      </ProjectCard>
      <AddToThreadButton
        refItem={{ kind: 'music-video', id: project.id, label: project.name || project.id }}
        hideTrigger
        open={threadPickerOpen}
        onOpenChange={setThreadPickerOpen}
        anchorRef={menuRef}
      />
    </>
  );
}

/** The card's one line after the version: song, stage, shots and spend. */
function MusicVideoCardFacts({ project, trackLabel }) {
  const scenes = Array.isArray(project.scenes) ? project.scenes : [];
  const clips = project.clipCount ?? scenes.filter((s) => s.videoHistoryId).length;
  const frames = project.frameCount ?? scenes.filter((s) => s.referenceImageId).length;
  const stageId = project.stage || deriveStages(project).current;
  const spend = project.spend || projectSpend(project);
  const facts = [
    MUSIC_VIDEO_STAGES.find((s) => s.id === stageId)?.label || stageId,
    project.trackId && trackLabel,
    project.shotSummary || projectShotSummary(project),
    clips > 0 ? plural(clips, 'clip') : frames > 0 && plural(frames, 'frame'),
    (spend.capUsd != null || spend.spentUsd > 0)
      && `${formatUsd(spend.spentUsd)}${spend.capUsd != null ? ` / ${formatUsd(spend.capUsd, { trimWhole: true })}` : ''}`,
  ].filter(Boolean).join(' · ');
  return <span className="truncate" title={facts}>· {facts}</span>;
}

function resolveProjectRunPill(project) {
  // A summary carries run flags because it can't derive attention items.
  if (!project.preview) return projectRunPill(project);
  if (project.runInterrupted) return { id: 'interrupted', label: 'Interrupted', tone: 'warn' };
  if (project.runAwaiting) return { id: 'needs-you', label: 'Needs you', tone: 'warn' };
  if (project.runStatus === 'running' || project.status === 'rendering') {
    return { id: 'running', label: 'Running', tone: 'muted' };
  }
  return null;
}

function resolveProjectStatusLabel(status, preview, draftMedia) {
  if (preview.stale) return 'Final out of date';
  if (preview.source !== 'animatic') return status;
  if (draftMedia?.src !== preview.src) return 'Imported draft';
  if (draftMedia?.available === false) return 'Draft unavailable';
  if (!draftMedia?.available) return 'Imported draft';
  if (preview.reviewStatus === 'pending') return 'Ready to review';
  if (preview.reviewStatus === 'approved') return 'Draft reviewed';
  return 'Changes requested';
}

/**
 * The card picture. The play control and the player sit above the card's title link (`z-10`), so starting
 * playback never navigates.
 */
function MusicVideoCardCover({ name, preview, importedDraft, onDraftMediaChange }) {
  const [playing, setPlaying] = useState(false);
  // When preview target changes, stop playing
  useEffect(() => {
    setPlaying(false);
  }, [preview.jobId, preview.src]);

  // Video resolution via hook (lazy: only when playing)
  const { src: resolvedSrc, resolving, retry: retryResolve } = useVideoFileSrc(preview.jobId, {
    enabled: playing && preview.kind === 'video',
  });

  if (playing) {
    return (
      <div className="relative z-10 h-full w-full">
        {resolving ? (
          <div className="flex h-full w-full items-center justify-center text-xs text-gray-400">Loading video…</div>
        ) : (
          <ScenePreview
            jobId={preview.jobId}
            src={resolvedSrc || preview.src}
            onRetry={retryResolve}
            label={`${name} — ${preview.label}`}
            aspectClass="h-full w-full"
            autoPlay
          />
        )}
      </div>
    );
  }

  return (
    <>
      <MusicVideoCardFrame name={name} preview={preview} importedDraft={importedDraft} onDraftMediaChange={onDraftMediaChange} />
      {preview.kind === 'video' && (
        <button
          type="button"
          onClick={() => setPlaying(true)}
          aria-label={`Play ${preview.label} for ${name}`}
          title={`Play ${preview.label}`}
          className="port-media-overlay-strong absolute z-10 w-11 h-11 flex items-center justify-center rounded-full hover:scale-105 transition-all shadow-lg focus:outline-hidden focus:ring-2 focus:ring-port-accent"
        >
          <Play size={16} className="ml-0.5" aria-hidden="true" />
        </button>
      )}
    </>
  );
}

function MusicVideoCardFrame({ name, preview, importedDraft, onDraftMediaChange }) {
  return (
    <div className="h-full w-full">
      {preview.kind === 'video' ? (
        <>
          {importedDraft ? <VideoArtifactThumbnail src={preview.src}
            className="w-full h-full"
            onLoadedData={() => onDraftMediaChange({ src: preview.src, available: true })}
            onError={() => onDraftMediaChange({ src: preview.src, available: false })} /> : <MediaImage
            thumbnail
            src={preview.poster}
            alt={`${name} preview`}
            loading="lazy"
            className="w-full h-full"
          />}
          <span className="port-media-overlay-strong absolute bottom-1.5 left-1.5 px-1.5 py-0.5 rounded text-[10px] font-medium pointer-events-none flex items-center gap-1">
            <Film size={10} aria-hidden="true" /> {preview.label}
          </span>
        </>
      ) : preview.kind === 'image' ? (
        <>
          <MediaImage
            thumbnail
            src={preview.src}
            fallbackSrc={preview.fallbackSrc}
            alt={`${name} frame`}
            loading="lazy"
            className="w-full h-full"
          />
          <span className="port-media-overlay-strong absolute bottom-1.5 left-1.5 px-1.5 py-0.5 rounded text-[10px] font-medium pointer-events-none">
            {preview.label}
          </span>
        </>
      ) : (
        <div className="w-full h-full flex flex-col items-center justify-center gap-1.5 text-gray-400 text-xs">
          <Film size={22} className="opacity-40" aria-hidden="true" />
          <span>No render preview yet</span>
        </div>
      )}
    </div>
  );
}
