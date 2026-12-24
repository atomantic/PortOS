import ProgressBar from '../ui/ProgressBar.jsx';
import { useState, useEffect, useRef } from 'react';
import { ExternalLink, Film, Play, Music, Wand2, Sparkles, Copy, Trash2, ArrowUpRight, ChevronLeft, ChevronRight, ListTodo, Pencil } from '../icons';
import MediaImage from '../MediaImage.jsx';
import ScenePreview from '../creative-director/ScenePreview.jsx';
import VideoArtifactThumbnail from './VideoArtifactThumbnail.jsx';
import ConfirmButtonPair from '../ui/ConfirmButtonPair.jsx';
import AddToThreadButton from '../threads/AddToThreadButton.jsx';
import OverflowMenu from '../ui/OverflowMenu.jsx';
import ThreadNextStepLine from '../threads/ThreadNextStepLine.jsx';
import { Link } from '../../lib/router/index.js';
import { threadRefUrl } from '../../lib/threadRefKinds.js';
import { isHttpUrl } from '../../lib/urlNormalize.js';
import { formatUsd } from '../../lib/formatters.js';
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
  // The review entry is the only footer button; a plain project entry is the picture and title link.
  const reviewLabel = importedDraft ? 'Review draft' : preview.source === 'final' ? 'Review video' : null;
  const href = `/music-video/${encodeURIComponent(project.id)}`;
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
  const menuItems = [
    onRename && { id: 'rename', label: 'Rename', icon: Pencil, onSelect: onRename },
    { id: 'fork', label: cloning ? 'Forking…' : 'Fork', icon: Copy, disabled: cloning, onSelect: () => onClone?.() },
    { id: 'thread', label: 'Add to thread', icon: ListTodo, onSelect: () => setThreadPickerOpen(true) },
  ].filter(Boolean);

  return (
    <div
      data-testid={`mv-project-card-${project.id}`}
      className="bg-port-card border border-port-border rounded-lg p-4 flex flex-col justify-between hover:border-port-accent/40 transition-colors space-y-3 min-w-0"
    >
      <MusicVideoCardPicture
        name={project.name}
        href={href}
        onOpen={openProject}
        preview={preview}
        importedDraft={importedDraft}
        onDraftMediaChange={setDraftMedia}
      />
      {/* Version, run and stage state, then the actions that used to crowd the title */}
      <div className="space-y-1.5 min-w-0">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-1 min-w-0">
            {versionCount > 1 ? (
              <span className="flex items-center gap-0.5 text-[10px] px-1 py-0.5 rounded bg-port-border text-port-text-muted font-mono" data-testid={`mv-version-switcher-${project.id}`}>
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
              <span className="text-[10px] px-1.5 py-0.5 rounded bg-port-border text-port-text-muted font-mono">
                v{project.version || 1}
              </span>
            )}
            {pill && (
              <span data-testid={`mv-run-pill-${project.id}`} className={`text-[10px] font-medium px-2 py-0.5 rounded ${PILL_TONES[pill.tone]}`}>
                {pill.label}
              </span>
            )}
            <Pill size="xs" bordered={false} className="font-medium" tone={preview.stale ? jobStatusTone('stale') : STAGE_TONES[project.status] || jobStatusTone(project.status)}>
              {resolveProjectStatusLabel(project.status, preview, draftMedia)}
            </Pill>
          </div>
          <div className="flex items-center gap-1 shrink-0">
            <OverflowMenu
              label={`More actions for ${project.name}`}
              triggerRef={menuRef}
              items={menuItems}
            />
            <AddToThreadButton
              refItem={{ kind: 'music-video', id: project.id, label: project.name || project.id }}
              hideTrigger
              open={threadPickerOpen}
              onOpenChange={setThreadPickerOpen}
              anchorRef={menuRef}
            />
          </div>
        </div>
        {thread && <div className="min-w-0"><ThreadNextStepLine thread={thread} /></div>}
      </div>

      <MusicVideoCardDetails project={project} trackLabel={trackLabel} trackLinkable={trackLinkable} universeNames={universeNames} />
      {/* Footer Actions */}
      <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-port-border mt-auto shrink-0">
        <div className="flex flex-wrap items-center gap-1.5">
          {reviewLabel && onReview && (
            <button
              type="button"
              onClick={onReview}
              aria-label={`${reviewLabel} ${project.name}`}
              className="port-studio-btn port-studio-btn-primary flex gap-1 min-h-[44px]"
            >
              {reviewLabel} <ArrowUpRight size={13} aria-hidden="true" />
            </button>
          )}
          {releaseUrl && (
            <a
              href={releaseUrl}
              target="_blank"
              rel="noopener noreferrer"
              aria-label={`Watch ${project.name}`}
              title="Watch the released video"
              className="bg-port-bg border border-port-border hover:bg-port-border/40 text-port-text rounded px-2 py-1 text-xs flex items-center gap-1 min-h-[44px] transition-colors"
            >
              Watch <ExternalLink size={13} aria-hidden="true" />
            </a>
          )}
        </div>

        {project.libraryArchived === true && (isConfirmingDelete ? (
          <ConfirmButtonPair
            prompt="Delete?"
            confirmText="Delete"
            ariaLabel={`Confirm delete project ${project.name}`}
            confirmAriaLabel={`Confirm delete project ${project.name}`}
            onConfirm={onConfirmDelete}
            onCancel={onCancelDelete}
          />
        ) : (
          <button
            type="button"
            onClick={onRequestDelete}
            title={`Delete project ${project.name}`}
            aria-label={`Delete project ${project.name}`}
            className="flex min-h-[44px] min-w-[44px] items-center justify-center rounded border border-port-border px-2 py-1 text-xs text-port-error hover:bg-port-error/10 transition-colors"
          >
            <Trash2 size={13} aria-hidden="true" />
          </button>
        ))}
      </div>
    </div>
  );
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
 * The picture and the title are one link to the project. The play control sits over the picture as a
 * sibling, not inside the link, so it can start playback without navigating.
 */
function MusicVideoCardPicture({ name, href, onOpen, preview, importedDraft, onDraftMediaChange }) {
  const [playing, setPlaying] = useState(false);
  // When preview target changes, stop playing
  useEffect(() => {
    setPlaying(false);
  }, [preview.jobId, preview.src]);

  // Video resolution via hook (lazy: only when playing)
  const { src: resolvedSrc, resolving, retry: retryResolve } = useVideoFileSrc(preview.jobId, {
    enabled: playing && preview.kind === 'video',
  });
  const canPlay = !playing && preview.kind === 'video';

  return (
    <div className="relative min-w-0 space-y-2">
      {playing && (
        <div className="relative aspect-video rounded bg-port-bg border border-port-border overflow-hidden">
          {resolving ? (
            <div className="w-full h-full flex items-center justify-center text-xs text-port-text-muted">
              Loading video…
            </div>
          ) : (
            <ScenePreview
              jobId={preview.jobId}
              src={resolvedSrc || preview.src}
              onRetry={retryResolve}
              label={`${name} — ${preview.label}`}
              aspectClass="aspect-video"
              autoPlay
            />
          )}
        </div>
      )}
      <Link
        to={href}
        onClick={onOpen}
        className="block min-w-0 space-y-2 rounded focus:outline-none focus-visible:ring-2 focus-visible:ring-port-accent"
      >
        {!playing && (
          <MusicVideoCardFrame name={name} preview={preview} importedDraft={importedDraft} onDraftMediaChange={onDraftMediaChange} />
        )}
        <h3 className="text-left font-semibold text-base text-port-text break-words" title={name}>
          {name}
        </h3>
      </Link>
      {canPlay && (
        <div className="pointer-events-none absolute inset-x-0 top-0 aspect-video flex items-center justify-center">
          <button
            type="button"
            onClick={() => setPlaying(true)}
            aria-label={`Play ${preview.label} for ${name}`}
            title={`Play ${preview.label}`}
            className="pointer-events-auto port-media-overlay-strong w-11 h-11 flex items-center justify-center rounded-full hover:scale-105 transition-all shadow-lg focus:outline-none focus:ring-2 focus:ring-port-accent"
          >
            <Play size={16} className="ml-0.5" aria-hidden="true" />
          </button>
        </div>
      )}
    </div>
  );
}

function MusicVideoCardFrame({ name, preview, importedDraft, onDraftMediaChange }) {
  return (
    <div className={`relative ${preview.kind === 'none' ? 'min-h-[4rem]' : 'aspect-video'} rounded bg-port-bg border border-port-border overflow-hidden shrink-0`}>
      {preview.kind === 'video' ? (
        <>
          {importedDraft ? <VideoArtifactThumbnail src={preview.src}
            className="w-full h-full object-cover"
            onLoadedData={() => onDraftMediaChange({ src: preview.src, available: true })}
            onError={() => onDraftMediaChange({ src: preview.src, available: false })} /> : <MediaImage
            thumbnail
            src={preview.poster}
            alt={`${name} preview`}
            loading="lazy"
            className="w-full h-full object-cover"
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
            className="w-full h-full object-cover"
          />
          <span className="port-media-overlay-strong absolute bottom-1.5 left-1.5 px-1.5 py-0.5 rounded text-[10px] font-medium pointer-events-none">
            {preview.label}
          </span>
        </>
      ) : (
        <div className="w-full h-full flex flex-col items-center justify-center gap-1.5 text-port-text-muted text-xs">
          <Film size={22} className="opacity-40" aria-hidden="true" />
          <span>No render preview yet</span>
        </div>
      )}
    </div>
  );
}

function MusicVideoCardDetails({ project, trackLabel, trackLinkable, universeNames }) {
  const scenes = Array.isArray(project.scenes) ? project.scenes : [];
  const sceneCount = project.sceneCount ?? scenes.length;
  const scenesWithClips = project.clipCount ?? scenes.filter((s) => s.videoHistoryId).length;
  const scenesWithFrames = project.frameCount ?? scenes.filter((s) => s.referenceImageId).length;
  const scenesProgressPct = sceneCount > 0 ? Math.round((scenesWithClips / sceneCount) * 100) : 0;

  const currentStageId = project.stage || deriveStages(project).current;
  const currentStageObj = MUSIC_VIDEO_STAGES.find((s) => s.id === currentStageId);
  const stageLabel = currentStageObj?.label || currentStageId;

  const spend = project.spend || projectSpend(project);
  const audioTitle = trackLabel || project.uploadedAudioFilename || null;
  const conceptText = project.concept?.style || project.concept?.prompt || null;
  const palette = Array.isArray(project.visualSpec?.palette) ? project.visualSpec.palette : [];

  return (
    <details className="text-xs">
    <summary className="min-h-[44px] cursor-pointer flex items-center text-port-text-muted">Production details · {stageLabel}</summary>
    <div className="space-y-2 text-xs">
      {/* Mode & Stage indicators */}
      <div className="flex flex-wrap items-center gap-1.5 text-[10px]">
        {project.mode === 'autonomous' ? (
          <span className="px-1.5 py-0.5 rounded bg-port-accent/20 text-port-accent border border-port-accent/30 flex items-center gap-1">
            <Wand2 size={10} aria-hidden="true" /> Autopilot
          </span>
        ) : (
          <span className="px-1.5 py-0.5 rounded bg-port-border/60 text-port-text-muted flex items-center gap-1">
            <Film size={10} aria-hidden="true" /> Director
          </span>
        )}
        <span className="px-1.5 py-0.5 rounded bg-port-bg border border-port-border text-port-text-muted">
          Stage: <strong className="text-port-text font-medium">{stageLabel}</strong>
        </span>
        {project.concept?.universeId && (() => {
          const universeId = project.concept.universeId;
          // A null map means the universe list is still loading; only a loaded list can say a universe is gone.
          const universeName = universeNames?.get(universeId);
          const chipText = universeName || (universeNames ? 'Universe unavailable' : 'Universe');
          const chipClass = 'px-1.5 py-0.5 rounded bg-port-accent/10 text-port-accent border border-port-accent/30 flex items-center gap-1';
          return universeName ? (
            <Link to={threadRefUrl('universe', universeId)} className={`${chipClass} hover:bg-port-accent/20`}>
              <Sparkles size={10} aria-hidden="true" /> {chipText}
            </Link>
          ) : (
            <span className={chipClass}><Sparkles size={10} aria-hidden="true" /> {chipText}</span>
          );
        })()}
      </div>

      {/* Audio row */}
      <div className="flex items-center justify-between gap-2 text-port-text-muted">
        <span className="flex items-center gap-1.5 truncate font-medium text-port-text" title={audioTitle || 'No audio track'}>
          <Music size={13} className="text-port-accent shrink-0" aria-hidden="true" />
          {trackLinkable && trackLabel
            ? <Link to={`/music/tracks/${encodeURIComponent(project.trackId)}`} className="truncate hover:underline">{audioTitle}</Link>
            : <span className="truncate">{audioTitle || 'No audio track'}</span>}
        </span>
        {project.audioAnalysis?.bpm ? (
          <span className="shrink-0 text-[10px] font-mono px-1.5 py-0.5 rounded bg-port-bg border border-port-border">
            {project.audioAnalysis.bpm} BPM
          </span>
        ) : null}
      </div>
      {project.songAudioChange && (
        <p className="text-port-warning">The song audio was replaced. Check the timing in Setup.</p>
      )}

      {/* Configuration Badges */}
      <div className="flex flex-wrap items-center gap-1.5 text-[10px]">
        <span className="px-1.5 py-0.5 rounded bg-port-bg border border-port-border font-mono text-[10px]" title="Video Backend">
          {project.videoSettings?.backend || 'local'}
        </span>
        {project.videoSettings?.modelId && (
          <span className="px-1.5 py-0.5 rounded bg-port-bg border border-port-border font-mono text-[10px] truncate max-w-[120px]" title={`Model: ${project.videoSettings.modelId}`}>
            {project.videoSettings.modelId}
          </span>
        )}
        <span className="px-1.5 py-0.5 rounded bg-port-bg border border-port-border text-[10px]">
          {project.videoSettings?.generationMode === 'text' ? 'T2V' : 'I2V'}
        </span>
        {project.videoSettings?.audioReactiveLora && (
          <span className="px-1.5 py-0.5 rounded bg-port-accent/15 text-port-accent text-[10px] border border-port-accent/30" title="Audio Reactive LoRA">
            Reactive
          </span>
        )}
        {project.vocalStemFilename && (
          <span className="px-1.5 py-0.5 rounded bg-port-accent/15 text-port-accent text-[10px] border border-port-accent/30">
            Vocal Stem
          </span>
        )}
        {project.midiTranscription && (
          <span className="px-1.5 py-0.5 rounded bg-port-accent/15 text-port-accent text-[10px] border border-port-accent/30">
            MIDI
          </span>
        )}
        {project.composition?.mode && project.composition.mode !== 'concat' && (
          <span className="px-1.5 py-0.5 rounded bg-port-bg border border-port-border text-[10px] capitalize">
            {project.composition.mode}
          </span>
        )}
        {palette.length > 0 && (
          <div className="flex items-center gap-0.5 ml-1" title="Color palette">
            {palette.slice(0, 5).map((color, idx) => (
              <span
                key={idx}
                className="w-2.5 h-2.5 rounded-full border border-port-border shrink-0"
                style={{ backgroundColor: color }}
                title={color}
              />
            ))}
          </div>
        )}
      </div>

      {/* Concept / Style snippet */}
      {conceptText && (
        <p className="text-[11px] text-port-text-muted italic line-clamp-1 truncate" title={conceptText}>
          &ldquo;{conceptText}&rdquo;
        </p>
      )}

      {/* Storyboard & scenes progress */}
      <div className="space-y-1 pt-1.5 border-t border-port-border/40 text-[11px]">
        <div className="flex items-center justify-between text-port-text-muted">
          <span>
            {project.shotSummary || projectShotSummary(project)}
            {scenesWithClips > 0 ? ` · ${scenesWithClips} clip${scenesWithClips === 1 ? '' : 's'}` : ''}
            {scenesWithFrames > 0 && scenesWithClips === 0 ? ` · ${scenesWithFrames} frame${scenesWithFrames === 1 ? '' : 's'}` : ''}
          </span>
          {spend.capUsd != null || spend.spentUsd > 0 ? (
            <span className="font-mono text-port-text-muted">
              {formatUsd(spend.spentUsd)}{spend.capUsd != null ? ` / ${formatUsd(spend.capUsd, { trimWhole: true })}` : ''}
            </span>
          ) : null}
        </div>
        {sceneCount > 0 && (
          <ProgressBar
            percent={scenesProgressPct}
            label="Scene clips rendered"
            valueText={`${scenesProgressPct}% clips rendered`}
            title={`${scenesProgressPct}% clips rendered`}
            duration={300}
          />
        )}
      </div>
    </div>

    </details>
  );
}
