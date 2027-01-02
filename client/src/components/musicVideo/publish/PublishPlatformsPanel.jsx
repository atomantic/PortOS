import { isSunoSongUrl, sunoSongIdFromUrl, sunoSongUrl } from '../../../../../server/lib/sunoSong.js';
import { formatDateTime } from '../../../lib/formatters.js';
import { hasPublishReceipt } from '../../../../../server/lib/musicVideo/musicVideoPublishExports.js';
import PostReminder from './PostReminder.jsx';
import { unfoldToAnchor } from '../../../lib/unfoldToAnchor.js';
import { publishRowAnchor } from '../../../lib/musicVideoStages.js';
import { useState } from 'react';
import { Globe } from '../../icons';
import { PUBLISH_TARGETS } from './PublishPostingPanel.jsx';
import { DestinationCopy } from './PublishCopyCard.jsx';
import YoutubeThumbnailPanel from './YoutubeThumbnailPanel.jsx';
import CoverArtPanel from './CoverArtPanel.jsx';
import { commitOnEnter } from '../../../lib/a11yKeyboard.js';
import ListLoadError from '../../ui/ListLoadError.jsx';
import OverflowMenu from '../../ui/OverflowMenu.jsx';
import { listTrackSummaries, trackAudioUrl } from '../../../services/apiTracks.js';
import { setMediaReleaseTrack } from '../../../services/apiImageVideo.js';
import { trackOptionLabels } from '../../../lib/trackOptionLabels.js';
import useListResource from '../../../hooks/useListResource.js';
import { useSocketEvent } from '../../../hooks/useSocketEvent.js';

const loadTracks = async () => {
  const response = await listTrackSummaries({ silent: true });
  return Array.isArray(response) ? response : response.tracks;
};

function SoundtrackPreview({ track, savedSongUrl }) {
  const [failed, setFailed] = useState(false);
  const take = track.activeTake?.audioFilename === track.audioFilename ? track.activeTake : null;
  const savedSunoId = isSunoSongUrl(savedSongUrl) ? sunoSongIdFromUrl(savedSongUrl) : null;
  const activeSunoId = take?.source === 'suno' ? take.sunoSongId : null;
  return (
    <div className="min-w-0 space-y-1">
      <audio controls preload="none" aria-label={`Preview soundtrack: ${track.title}`} src={trackAudioUrl(track.audioFilename)}
        className="block w-full min-w-0 max-w-xl" onError={() => setFailed(true)} />
      {take && (
        <p className="flex flex-wrap gap-x-2 gap-y-1 text-port-text-muted">
          <span className="min-w-0 break-words">Active take{take.title ? ` · ${take.title}` : ''}{take.createdAt ? ` · Added ${formatDateTime(take.createdAt)}` : ''}</span>
          {activeSunoId && <a className="text-port-accent hover:underline" href={sunoSongUrl(activeSunoId)} target="_blank" rel="noreferrer">Open active Suno take</a>}
        </p>
      )}
      {activeSunoId && savedSunoId && activeSunoId !== savedSunoId && (
        <p role="status" className="text-port-warning">The saved Song URL points to a different Suno take. Review the link in Release copy.</p>
      )}
      {failed && <p role="status" className="text-port-warning">The selected track’s audio could not be played.</p>}
    </div>
  );
}

function Soundtrack({ project, replaceProject }) {
  const library = useListResource(loadTracks);
  // The active audio can change in the Music library while this release is open.
  useSocketEvent('track:changed', library.retry, { reconcile: library.retry });
  const [saving, setSaving] = useState(false);
  const labels = trackOptionLabels(library.items);
  const selected = library.items.find(track => track.id === project.trackId);
  const select = (trackId) => {
    setSaving(true);
    setMediaReleaseTrack(project.id, trackId || null, ...project?.filmVersion ? [{ headers: { 'x-portos-release-render': project.renderHistoryId } }] : []).then(replaceProject).catch(() => {}).finally(() => setSaving(false));
  };
  if (library.state === 'error') return <ListLoadError what="the music library" onRetry={library.retry} error={library.error} />;
  return (
    <div className="space-y-1">
      <label className="block font-medium" htmlFor="release-song">Soundtrack for music services</label>
      <select id="release-song" value={project.trackId || ''} onChange={e => select(e.target.value)} disabled={saving || library.state === 'loading'}
        className="block w-full min-h-11 rounded border border-port-border bg-port-bg px-2 sm:max-w-xl">
        <option value="">No linked track</option>
        {project.trackId && !labels.has(project.trackId) && <option value={project.trackId}>Linked track unavailable</option>}
        {library.items.map(t => <option key={t.id} disabled={!t.audioFilename || !t.title} value={t.id}>{labels.get(t.id)}</option>)}
      </select>
      {library.state === 'loading' && project.trackId && <p role="status" className="text-port-text-muted">Checking selected soundtrack…</p>}
      {library.state === 'ready' && project.trackId && (selected?.audioFilename && selected?.title
        ? <SoundtrackPreview key={`${selected.id}:${selected.audioFilename}`} track={selected} savedSongUrl={project.publishKit?.links?.song} />
        : <p role="status" className="text-port-warning">The selected track has no available audio to preview.</p>)}
      <p className="text-port-text-muted">DistroKid uses the track’s own title and audio. The video keeps its original mix.</p>
    </div>
  );
}

function historyLine(h) {
  if (!h?.posts) return 'No posts yet';
  const rated = ['good', 'mixed', 'poor'].filter((k) => h[k]).map((k) => `${h[k]} ${k}`);
  return `${h.posts} post${h.posts === 1 ? '' : 's'}${rated.length ? ` · ${rated.join(' · ')}` : ''}`;
}

function History({ h }) {
  const latest = h?.notes?.[0];
  return (
    <div className="min-w-0 flex-1 text-[11px] text-port-text-muted">
      <span>{historyLine(h)}</span>
      {latest?.notes && <span className="block truncate" title={latest.notes}>Last note: {latest.notes}</span>}
    </div>
  );
}

function AccountInput({ id, label, initial, placeholder, onSave }) {
  const [value, setValue] = useState(initial || '');
  return (
    <input id={id} value={value} aria-label={`${label} account`} placeholder={placeholder || '@handle (optional)'}
      onChange={(e) => setValue(e.target.value)} onKeyDown={commitOnEnter}
      onBlur={() => { if (value.trim() !== (initial || '')) onSave(value.trim() || null); }}
      className="min-w-0 w-36 grow bg-port-bg border border-port-border rounded px-1.5 py-1 text-xs min-h-[44px] pointer-fine:sm:min-h-0 disabled:opacity-50" />
  );
}

const MUSIC_TARGETS = new Set(['suno', 'sunoHook', 'distrokid']);
const DESTINATION_GRID = 'grid items-start gap-3 [grid-template-columns:repeat(auto-fit,minmax(min(100%,24rem),1fr))]';

export default function PublishPlatformsPanel({ publishing, publishKit, project, replaceProject, save, renderPost }) {
  // Folded unless nothing is on yet, so the way to turn a platform on is visible.
  const [moreChoice, setMoreChoice] = useState(null);
  const { platforms, platformsError, retryPlatforms, history, setPlatform, enabledTargets, setTargetSkipped } = publishing;
  if (!platforms && !publishKit) {
    if (!platformsError) return null;
    return (
      <section aria-label="Release destinations" className="rounded-lg border border-port-border bg-port-card p-3 text-xs">
        <ListLoadError what="release destinations" error={platformsError} onRetry={retryPlatforms} />
      </section>
    );
  }
  const on = platforms ? PUBLISH_TARGETS.filter(({ target }) => platforms[target]?.enabled) : [];
  const off = platforms ? PUBLISH_TARGETS.filter(({ target }) => !platforms[target]?.enabled) : [];
  const youtube = on.find(({ target }) => target === 'youtube');
  const music = on.filter(({ target }) => MUSIC_TARGETS.has(target));
  const videoAndSocial = on.filter(({ target }) => target !== 'youtube' && !MUSIC_TARGETS.has(target));
  const ordered = [youtube, ...videoAndSocial, ...music].filter(Boolean);
  const includedCount = on.filter(({ target }) => enabledTargets?.includes(target)).length;
  const moreOpen = moreChoice ?? !on.length;
  const songServices = music.some(({ target }) => enabledTargets?.includes(target));
  const jump = target => {
    const card = document.getElementById(`destination-${target}`);
    if (!card) return;
    const row = document.getElementById(publishRowAnchor(target));
    if (row) unfoldToAnchor(row);
    card.querySelector('input')?.focus({ preventScroll: true });
    card.scrollIntoView?.({ block: 'start' });
  };
  const done = on.filter(({ target }) => enabledTargets?.includes(target) && hasPublishReceipt(project?.publishKit?.posts?.[target])).length;
  const renderDestination = entry => {
    const { target, label, accountPlaceholder } = entry;
    const p = platforms[target] || {};
    const checked = enabledTargets?.includes(target) === true;
    const sharesDescription = target === 'suno' && enabledTargets?.includes('youtube');
    const copy = options => checked && save && (
      <>
        {sharesDescription ? <p className="text-port-text-muted">Uses the YouTube description.</p> :
          <DestinationCopy project={project} singlePost={options?.singlePost} platform={target === 'suno' ? 'youtube' : target} save={save} />}
      </>
    );
    return (
      <li key={target} id={`destination-${target}`} className={`min-w-0 scroll-mt-[calc(var(--mv-header-h,0px)+1rem)] rounded-lg border bg-port-card px-3 py-2 space-y-2 ${checked ? 'border-port-accent/50' : 'border-port-border'}`}>
        <div className="flex items-center justify-between gap-2">
          <label className={`flex items-center gap-2 text-sm min-h-[44px] cursor-pointer pointer-fine:sm:min-h-0 ${checked ? '' : 'text-port-text-muted'}`}>
            <input type="checkbox" aria-label={`Include ${label}`} className="accent-port-accent" checked={checked}
              onChange={(e) => setTargetSkipped(target, !e.target.checked)} />
            <span className="font-medium">{label}</span>
          </label>
          <OverflowMenu label={`${label} options`}
            items={[{ id: 'turn-off', label: `Turn off ${label} for all releases`, onSelect: () => setPlatform(target, { enabled: false }) }]} />
        </div>
        {target === 'substackNotes' && enabledTargets?.includes('substack') && (
          <p className="text-port-text-muted">A main Substack post can create a Note automatically. Include this destination only if you want a separate, additional Note.</p>
        )}
        {checked && (
          <>
            <div className="flex flex-wrap items-center gap-2">
              <AccountInput key={`${target}-${p.account || ''}`} id={`mv-platform-${target}-account`} label={label} initial={p.account} placeholder={accountPlaceholder}
                onSave={(account) => setPlatform(target, { account })} />
              <History h={history?.[target]} />
            </div>
            {project && !hasPublishReceipt(project.publishKit?.posts?.[target]) && <PostReminder key={project.id} project={project} entry={entry} />}
            {renderPost ? <ul>{renderPost(entry, copy)}</ul> : copy()}
          </>
        )}
      </li>
    );
  };
  return (
    <section aria-label="Release destinations" className="min-w-0 space-y-3 text-xs">
      <div className="flex flex-wrap items-center gap-2">
        <Globe size={16} aria-hidden="true" />
        <h3 className="text-sm font-semibold">Release destinations</h3>
        {platforms && <span className="text-port-text-muted">{includedCount} of {on.length} included · {done} done</span>}
        {includedCount > 0 && <progress className="h-1.5 w-24 accent-port-accent" aria-label="Destinations completed" value={done} max={includedCount} />}
        {on.length > 1 && (
          <select aria-label="Jump to destination" className="ml-auto min-h-9 max-w-full rounded border border-port-border bg-port-bg px-2" value=""
            onChange={e => jump(e.target.value)}>
            <option value="" disabled>Jump to destination…</option>
            {ordered.map(({ target, label }) => (
              <option key={target} value={target}>{label} · {!enabledTargets?.includes(target) ? 'Skipped' : hasPublishReceipt(project?.publishKit?.posts?.[target]) ? 'Done' : 'To do'}</option>
            ))}
          </select>
        )}
      </div>
      <p className="text-port-text-muted">
        Check a destination to edit its draft. Accounts apply across releases. Edits save when you leave a field.{' '}
        {renderPost ? 'Fill draft opens the PortOS Browser. Review and post there, then record the link here.' : 'Build release assets to fill drafts.'}
      </p>
      {save && publishing.draftsError && <ListLoadError what="the drafts already filled" error={publishing.draftsError} onRetry={publishing.retryDrafts} />}
      {!platforms && platformsError && <ListLoadError what="release destinations" error={platformsError} onRetry={retryPlatforms} />}
      {(youtube || publishKit) && (
        <section aria-label="YouTube publishing" className="min-w-0 space-y-2 rounded-lg border border-port-border p-2">
          <h4 className="text-sm font-medium">YouTube publishing</h4>
          {youtube && <ul>{renderDestination(youtube)}</ul>}
          {publishKit && <YoutubeThumbnailPanel key={`yt-${project?.id}`} project={project} publishKit={publishKit} />}
        </section>
      )}
      {videoAndSocial.length > 0 && <ul className={DESTINATION_GRID}>{videoAndSocial.map(renderDestination)}</ul>}
      {(music.length > 0 || publishKit) && (
        <section aria-label="Music services" className="min-w-0 space-y-2 rounded-lg border border-port-border p-2">
          <h4 className="text-sm font-medium">Music services</h4>
          {songServices && project?.source?.timelineId && <Soundtrack project={project} replaceProject={replaceProject} />}
          {publishKit && <CoverArtPanel key={project?.id} project={project} publishKit={publishKit} />}
          {music.length > 0 && <ul className={DESTINATION_GRID}>{music.map(renderDestination)}</ul>}
        </section>
      )}
      {off.length > 0 && (
        <details open={moreOpen} onToggle={(e) => setMoreChoice(e.currentTarget.open)} className="rounded border border-port-border px-2">
          <summary className="flex min-h-[44px] cursor-pointer items-center font-medium pointer-fine:sm:min-h-8">More platforms ({off.length})</summary>
          <ul className="divide-y divide-port-border pb-1">
            {off.map(({ target, label }) => (
              <li key={target} className="py-1.5 flex flex-wrap items-center gap-2">
                <span className="min-w-[9rem] font-medium text-port-text-muted">{label}</span>
                <History h={history?.[target]} />
                <button type="button" onClick={() => setPlatform(target, { enabled: true })}
                  className="min-h-[44px] rounded border border-port-border bg-port-bg px-3 py-1 font-medium hover:border-port-accent/60 pointer-fine:sm:min-h-8">
                  Turn on<span className="sr-only"> {label}</span>
                </button>
              </li>
            ))}
          </ul>
        </details>
      )}
    </section>
  );
}
