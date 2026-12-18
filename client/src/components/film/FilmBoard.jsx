// Dockable Film Editor workspace composing Stage, Timeline, Shots, Takes & Prompt, Script, Cast, and Guide panes.

import { Suspense, useEffect, useMemo, useRef, useState } from 'react';
import { formatDurationSec, plural } from '../../lib/formatters.js';
import { noPointerFocusSurfaceProps } from '../../lib/a11yKeyboard.js';
import { downloadBlob } from '../../lib/downloadBlob.js';
import { lazyWithReload } from '../../lib/lazyWithReload.js';
import { findPaneForPanel } from '../../lib/dockLayout.js';
import useFileObjectUrl from '../../hooks/useFileObjectUrl.js';
import { BookOpen, Clapperboard, FileText, Film as FilmIcon, List, Music, Sparkles, Users } from '../icons';
import { trackAudioUrl } from '../../services/apiTracks.js';
import ShotStepper from '../musicVideo/shot/ShotStepper';
import ShotTimeline from '../musicVideo/shot/ShotTimeline';
import FilePickerButton from '../ui/FilePickerButton';
import DockWorkspace from '../ui/dock/DockWorkspace.jsx';
import FilmScriptEditor, { ScriptLines } from './FilmScriptEditor';
import useFilmPlayback from './useFilmPlayback';
import FilmSoundtrackPanel from './FilmSoundtrackPanel';

const CatalogCastPanel = lazyWithReload(() => import('../CatalogCastPanel'));
const shotName = (shot) => `shot ${shot.sceneId}`;
const time = formatDurationSec;

function ShotPrompt({ shot, onGenerate }) {
  const [prompt, setPrompt] = useState([shot.heading, shot.direction, shot.action].filter(Boolean).join('\n'));
  return (
    <details className="rounded border border-port-border/80 bg-port-bg/40 p-2">
      <summary className="cursor-pointer text-xs font-medium text-port-text">Prepare a frame or clip</summary>
      <label className="mt-2 block text-[11px] text-port-text-muted" htmlFor="film-prompt">Visual prompt for this shot</label>
      <textarea
        className="my-1.5 w-full rounded border border-port-border bg-port-bg p-2 text-xs leading-relaxed"
        rows={4}
        id="film-prompt"
        value={prompt}
        onChange={(event) => setPrompt(event.target.value)}
      />
      <div className="flex flex-wrap gap-1.5">
        <button type="button" disabled={!prompt.trim()} className="port-studio-btn" onClick={() => onGenerate('image', prompt)}>
          Open Image Gen
        </button>
        <button type="button" disabled={!prompt.trim()} className="port-studio-btn port-studio-btn-primary" onClick={() => onGenerate('video', prompt)}>
          Open Video Gen
        </button>
      </div>
    </details>
  );
}

function cueSheet(plan) {
  return plan.scenes.flatMap((shot) => shot.blocks.filter((line) => line.name).map((line) =>
    `${time(shot.startSec)} – ${time(shot.endSec)}   ${line.name}\n${line.text}`)).join('\n\n');
}

function FilmGuidePanel() {
  return (
    <div className="space-y-2 text-xs text-port-text-muted">
      <p className="font-medium text-port-text">Timing a screenplay</p>
      <p>
        Start scenes with <code>INT.</code> or <code>EXT.</code> and place{' '}
        <code>[[SHOT A1 10s | Wide on the doorway]]</code> above the action. Give each shot a unique ID.
      </p>
      <p>
        Add <code>[[SOUND Floorboards creak]]</code> for sound direction. Put a speaker in capitals above their lines and add <code>(V.O.)</code> for narration.
      </p>
      <p>
        Keep gallery takes across visits with <code>[[TAKE doorway.mp4 | First pass]]</code> under the shot note.
      </p>
    </div>
  );
}

function FilmStagePanel({
  shot, take, src, videoRef, sync, error, setError, onTryFiles,
}) {
  return (
    <div className="flex h-full min-h-0 flex-col bg-port-bg/30" {...noPointerFocusSurfaceProps}>
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-port-border/60 px-2.5 py-1 text-[11px] text-port-text-muted">
        <div className="flex min-w-0 items-center gap-2">
          <span className="shrink-0 font-mono font-semibold text-port-accent">
            S{shot.section} · {shot.sceneId}
          </span>
          <h3 className="min-w-0 truncate text-xs font-semibold text-port-text" title={shot.heading}>
            {shot.heading}
          </h3>
        </div>
        <span className="shrink-0 font-mono tabular-nums">
          {time(shot.startSec)} – {time(shot.endSec)}
        </span>
      </div>

      {src ? (
        <>
          <div className="relative flex min-h-0 flex-1 items-center justify-center overflow-hidden bg-black">
            {take.video ? (
              <video
                key={src}
                ref={videoRef}
                src={src}
                playsInline
                muted
                className="h-full w-full object-contain"
                aria-label={take.name}
                onLoadedMetadata={(e) => sync(e.currentTarget, shot.startSec)}
                onError={() => setError('This clip could not be opened.')}
              >
                <track kind="captions" />
              </video>
            ) : (
              <img
                src={src}
                className="h-full w-full object-contain"
                alt={take.name}
                onError={() => setError('This frame could not be opened.')}
              />
            )}
          </div>
          <div className="max-h-28 shrink-0 overflow-y-auto border-t border-port-border/60 px-3 py-2">
            <ScriptLines shot={shot} compact />
          </div>
        </>
      ) : (
        <div className="flex min-h-0 flex-1 flex-col justify-between overflow-y-auto p-4">
          <div className="mx-auto my-auto w-full max-w-xl space-y-3">
            <ScriptLines shot={shot} />
            <div className="pt-1">
              <FilePickerButton className="port-studio-btn" multiple accept="video/*,image/*" onChange={onTryFiles}>
                Drop or pick frame / clip
              </FilePickerButton>
            </div>
          </div>
        </div>
      )}

      {error && (
        <p role="alert" className="shrink-0 border-t border-port-error/40 bg-port-error/10 px-3 py-1 text-xs text-port-error">
          {error}
        </p>
      )}
    </div>
  );
}

function FilmShotsPanel({ plan, shot, position, select, lines, recording, setRecording, preview, read }) {
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-1.5 border-b border-port-border/60 px-2 py-1">
        <span className="text-[11px] tabular-nums text-port-text-muted">
          {plural(plan.sections.length, 'scene')} · {plural(plan.scenes.length, 'shot')} · {time(plan.duration)}
        </span>
        <ShotStepper
          scenes={plan.scenes}
          time={position.t}
          onSeek={(t) => {
            const next = plan.scenes.findLast((scene) => scene.startSec <= t);
            if (next) select(next);
          }}
        />
      </div>

      {plan.scenes.some((scene) => scene.estimated) && (
        <p className="shrink-0 border-b border-port-warning/30 bg-port-warning/10 px-2 py-1 text-[11px] text-port-warning">
          Provisional 8s timing on unnoted scenes.
        </p>
      )}

      <ol aria-label="Shot list" className="min-h-0 flex-1 divide-y divide-port-border/50 overflow-y-auto">
        {plan.scenes.map((item) => {
          const active = item === shot;
          const hasTakes = item.takes?.length > 0;
          return (
            <li key={item.sceneId}>
              <button
                type="button"
                onClick={() => select(item)}
                aria-current={active ? 'true' : undefined}
                className={`grid min-h-8 w-full grid-cols-[auto_1fr_auto] items-center gap-2 px-2 py-1 text-left text-xs transition-colors pointer-coarse:min-h-11 ${
                  active ? 'bg-port-accent/15 text-port-text' : 'hover:bg-port-border/30 text-port-text'
                }`}
              >
                <span className="font-mono text-[11px] tabular-nums text-port-accent">{time(item.startSec)}</span>
                <span className="min-w-0 truncate" title={`${item.sceneId} · ${item.direction || item.heading}`}>
                  <strong className="font-semibold">{item.sceneId}</strong> · {item.direction || item.heading}
                </span>
                {hasTakes && (
                  <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-port-success" title="Has linked takes" aria-hidden="true" />
                )}
              </button>
            </li>
          );
        })}
      </ol>

      <div className="flex shrink-0 flex-wrap items-center gap-1.5 border-t border-port-border/60 p-1.5">
        {lines && (
          <button type="button" className="port-studio-btn" onClick={() => downloadBlob(lines, 'Read-through.txt', 'text/plain')}>
            Voice cues
          </button>
        )}
        <FilePickerButton
          className="port-studio-btn"
          accept="audio/*"
          onChange={(event) => {
            const file = event.target.files?.[0];
            if (!file) return;
            preview(0);
            setRecording(file);
          }}
        >
          Try narration
        </FilePickerButton>
        {recording && (
          <button
            className="port-studio-btn max-w-full truncate"
            type="button"
            title={`Remove ${recording.name}`}
            onClick={() => { preview(read().t); setRecording(null); }}
          >
            Remove {recording.name}
          </button>
        )}
      </div>
    </div>
  );
}

function FilmTakesPromptPanel({ shot, take, choices, changeTakes, onTryFiles, onGenerate }) {
  return (
    <div className="space-y-2.5">
      <div className="space-y-1.5">
        <div className="flex flex-wrap items-center gap-1.5">
          <FilePickerButton className="port-studio-btn" multiple accept="video/*,image/*" onChange={onTryFiles}>
            Try frames or clips
          </FilePickerButton>
          {take && (
            <div className="flex min-w-0 flex-1 items-center gap-1.5">
              <label htmlFor="film-take" className="shrink-0 text-xs text-port-text-muted">Take</label>
              <select
                id="film-take"
                className="min-h-7 min-w-0 flex-1 rounded border border-port-border bg-port-bg px-2 text-xs pointer-coarse:min-h-11"
                value="0"
                onChange={(event) => {
                  const index = Number(event.target.value);
                  changeTakes([choices[index], ...choices.filter((_, i) => i !== index)]);
                }}
              >
                {choices.map((item, i) => <option key={i} value={i}>{item.name}</option>)}
              </select>
            </div>
          )}
        </div>
        {choices.length > 1 && (
          <div className="flex flex-wrap gap-1">
            {choices.map((item, i) => (
              <button
                key={`${item.name}-${i}`}
                type="button"
                aria-pressed={i === 0}
                className={`port-studio-btn text-[11px] ${i === 0 ? 'port-studio-btn-primary' : ''}`}
                onClick={() => changeTakes([choices[i], ...choices.filter((_, idx) => idx !== i)])}
              >
                {item.name}
              </button>
            ))}
          </div>
        )}
        <p className="text-[11px] text-port-text-subtle">
          Local files stay for this visit; short clips hold their final frame.
        </p>
      </div>

      {onGenerate && <ShotPrompt key={shot.sceneId} shot={shot} onGenerate={onGenerate} />}
    </div>
  );
}

function FilmCastPane({ workId, title, loaded, onLoad }) {
  if (!loaded) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-2 p-3 text-center">
        <p className="text-xs text-port-text-muted">Link characters and ingredients from your Catalog.</p>
        <button type="button" className="port-studio-btn" onClick={onLoad}>Load cast</button>
      </div>
    );
  }
  return (
    <Suspense fallback={<p role="status" className="text-xs text-port-text-muted">Opening cast…</p>}>
      <CatalogCastPanel refKind="work" refId={workId} refLabel={title} />
    </Suspense>
  );
}

export default function FilmWorkspace({
  workId, title, body, plan, shotId, reading, onChange, onView, onGenerate,
  disabled, dirty, missing, playingShotRef, soundtrack,
  dockLayout, onDockLayoutChange, castLoaded, onLoadCast,
}) {
  const [takes, setTakes] = useState({});
  const [recording, setRecording] = useState(null);
  const internalPlayingShot = useRef(null);
  const playingShot = playingShotRef || internalPlayingShot;
  const ready = !plan.issues.length && !!plan.scenes.length;
  const selected = plan.scenes.find((item) => item.sceneId === shotId);
  const staleShot = !reading && ready && Boolean(shotId) && !selected;

  const open = (id) => onView(id, false);
  const script = (id) => onView(id, true);

  // Keep route mode (/script vs /shot) synchronized with the pane hosting Stage / Script.
  useEffect(() => {
    onDockLayoutChange((prev) => {
      if (reading) {
        const pane = findPaneForPanel(prev, 'script');
        if (!pane || pane.activeTab === 'script') return prev;
        return activateInTree(prev, pane.id, 'script');
      }
      const stagePane = findPaneForPanel(prev, 'stage');
      const sharedWithScript = stagePane?.tabs.includes('script');
      if (!stagePane || !sharedWithScript || stagePane.activeTab === 'stage') return prev;
      return activateInTree(prev, stagePane.id, 'stage');
    });
  }, [reading, onDockLayoutChange]);

  // Activate cast lazy loading automatically if the user clicks the Cast tab in the dock.
  const castPane = findPaneForPanel(dockLayout, 'cast');
  const castTabActive = castPane?.activeTab === 'cast';
  const prevCastActive = useRef(castTabActive);
  useEffect(() => {
    if (!prevCastActive.current && castTabActive && !castLoaded) onLoadCast?.();
    prevCastActive.current = castTabActive;
  }, [castTabActive, castLoaded, onLoadCast]);

  const audioUrl = useFileObjectUrl(recording);
  const playback = useFilmPlayback(ready ? plan : { scenes: [], duration: 0 }, shotId, soundtrack.tracks);
  const missingTracks = Object.fromEntries(soundtrack.tracks.map((track) => [track.role, !!playback.trackErrors[track.filename]]));
  const shot = ready && !staleShot ? playback.shot : null;
  if (shot) playingShot.current = shot.sceneId;

  const audition = shot && Object.hasOwn(takes, shot.sceneId) ? takes[shot.sceneId] : [];
  const choices = shot ? [
    ...audition.map((item) => (item.file ? item : shot.takes.find((t) => t.src === item.src))).filter(Boolean),
    ...shot.takes.filter((item) => !audition.some((t) => t.src === item.src)),
  ] : [];
  const take = choices[0] ?? null;
  const localUrl = useFileObjectUrl(take?.file);
  const src = take?.file ? localUrl : take?.src;

  const select = (next) => {
    playback.preview(next.startSec);
    open(next.sceneId);
  };
  const changeTakes = (list) => {
    if (!shot) return;
    playback.preview(shot.startSec);
    setTakes((prev) => ({ ...prev, [shot.sceneId]: list }));
  };
  const onTryFiles = (event) => {
    const files = Array.from(event.target.files, (file) => ({ file, name: file.name, video: file.type.startsWith('video/') }));
    if (files.length) changeTakes([...files, ...choices]);
  };
  const lines = useMemo(() => (ready ? cueSheet(plan) : ''), [ready, plan]);

  const scriptPane = findPaneForPanel(dockLayout, 'script');
  const stagePane = findPaneForPanel(dockLayout, 'stage');
  const scriptVisible = reading || scriptPane?.activeTab === 'script';
  const stageVisible = !reading && stagePane?.activeTab === 'stage';

  // Ensure a blank or broken draft opens directly on the Script panel.
  useEffect(() => {
    if (!ready && scriptPane && scriptPane.activeTab !== 'script') {
      onDockLayoutChange((prev) => activateInTree(prev, scriptPane.id, 'script'));
    }
  }, [ready, scriptPane, onDockLayoutChange]);

  const panels = [
    {
      id: 'shots',
      title: 'Shots',
      icon: List,
      badge: ready ? plan.scenes.length : null,
      padless: true,
      content: ready && !staleShot && shot ? (
        <FilmShotsPanel
          plan={plan}
          shot={shot}
          position={playback.position}
          select={select}
          lines={lines}
          recording={recording}
          setRecording={setRecording}
          preview={playback.preview}
          read={playback.read}
        />
      ) : (
        <div className="p-3 text-xs text-port-text-muted">
          {staleShot ? 'Choose a shot from the start of the draft.' : 'No timed shots yet.'}
        </div>
      ),
    },
    {
      id: 'stage',
      title: 'Stage',
      icon: Clapperboard,
      padless: true,
      content: !ready ? (
        stageVisible ? (
          <div className="flex h-full flex-col items-center justify-center gap-2 p-4 text-center">
            <p role="alert" className="text-sm text-port-warning">{plan.issues[0] || 'Open the script to write your first scene.'}</p>
            <button type="button" className="port-studio-btn" onClick={() => script(undefined)}>Open script</button>
          </div>
        ) : null
      ) : staleShot ? (
        <div className="flex h-full items-center justify-center p-4 text-sm">{missing}</div>
      ) : (
        <FilmStagePanel
          shot={shot}
          take={take}
          src={src}
          videoRef={playback.video}
          sync={playback.sync}
          error={playback.error}
          setError={playback.setError}
          onTryFiles={onTryFiles}
        />
      ),
    },
    {
      id: 'script',
      title: 'Script',
      icon: FileText,
      content: scriptVisible ? (
        <FilmScriptEditor
          body={body}
          onChange={onChange}
          plan={plan}
          shotId={shotId}
          onSelect={script}
          onRehearse={open}
          disabled={disabled}
          dirty={dirty}
        />
      ) : null,
    },
    {
      id: 'timeline',
      title: 'Timeline',
      icon: FilmIcon,
      padless: true,
      content: ready && !staleShot && shot ? (
        <div className="min-h-0 flex-1 overflow-auto">
          <ShotTimeline
            flush
            project={plan}
            sections={plan.sections}
            sectionLabel="Scenes"
            cueTracks={plan.tracks}
            fitLabel="Fit the whole film"
            activeSceneId={shot.sceneId}
            songClock={playback.read}
            onSeek={playback.preview}
            onPreview={playback.preview}
            onOpenShot={select}
            shotName={shotName}
          />
        </div>
      ) : (
        <div className="flex h-full items-center justify-center p-3 text-xs text-port-text-muted">
          Add timed shots in Script to populate the timeline.
        </div>
      ),
    },
    {
      id: 'takes',
      title: 'Takes & Prompt',
      icon: Sparkles,
      badge: choices.length > 0 ? choices.length : null,
      content: ready && !staleShot && shot ? (
        <FilmTakesPromptPanel
          shot={shot}
          take={take}
          choices={choices}
          changeTakes={changeTakes}
          onTryFiles={onTryFiles}
          onGenerate={onGenerate}
        />
      ) : (
        <p className="text-xs text-port-text-muted">Select a shot to audition takes or craft a visual prompt.</p>
      ),
    },
    {
      id: 'cast',
      title: 'Cast',
      icon: Users,
      content: <FilmCastPane workId={workId} title={title} loaded={castLoaded} onLoad={onLoadCast} />,
    },
    {
      id: 'soundtrack',
      title: 'Soundtrack',
      icon: Music,
      badge: soundtrack.tracks.length || null,
      content: <FilmSoundtrackPanel soundtrack={soundtrack} missing={missingTracks} />,
    },
    {
      id: 'guide',
      title: 'Guide',
      icon: BookOpen,
      content: <FilmGuidePanel />,
    },
  ];

  // The audio elements live outside the dock so hiding a panel never stops them.
  return (
    <>
      <DockWorkspace
        layout={dockLayout}
        onLayoutChange={onDockLayoutChange}
        panels={panels}
        ariaLabel="Film editor workspace"
        className="flex-1 min-h-0"
      />
      {audioUrl && (
        <audio
          ref={playback.voice}
          src={audioUrl}
          preload="auto"
          onLoadedMetadata={(e) => playback.sync(e.currentTarget, 0)}
          onError={() => playback.setError('This recording could not be opened.')}
        >
          <track kind="captions" />
        </audio>
      )}
      {soundtrack.tracks.map((track) => (
        <audio
          key={`${track.role}:${track.filename}`}
          data-soundtrack={track.role}
          ref={(element) => {
            if (!element) return;
            element.volume = track.gain;
            element.muted = track.muted;
            playback.trackMedia.current.set(track.role, element);
          }}
          src={trackAudioUrl(track.filename)}
          preload="auto"
          onLoadedMetadata={(e) => playback.syncTrack(e.currentTarget, track)}
          onError={() => playback.failTrack(track.filename)}
        >
          <track kind="captions" />
        </audio>
      ))}
    </>
  );
}

function activateInTree(node, paneId, tabId) {
  if (!node) return node;
  if (node.type === 'pane') {
    if (node.id !== paneId) return node;
    const { folded: _f, collapsed: _c, ...rest } = node;
    return { ...rest, activeTab: tabId };
  }
  const children = node.children.map((c) => activateInTree(c, paneId, tabId));
  return { ...node, children };
}
