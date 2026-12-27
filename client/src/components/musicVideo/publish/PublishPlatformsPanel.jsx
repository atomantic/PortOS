import { useState } from 'react';
import { Globe } from '../../icons';
import { PUBLISH_TARGETS } from './PublishPostingPanel.jsx';
import PublishCard from './PublishCard.jsx';
import ListLoadError from '../../ui/ListLoadError.jsx';
import OverflowMenu from '../../ui/OverflowMenu.jsx';
import { listTrackSummaries } from '../../../services/apiTracks.js';
import { setMediaReleaseTrack } from '../../../services/apiImageVideo.js';
import { trackOptionLabels } from '../../../lib/trackOptionLabels.js';
import useListResource from '../../../hooks/useListResource.js';

const loadTracks = async () => {
  const response = await listTrackSummaries({ silent: true });
  return Array.isArray(response) ? response : response.tracks;
};

function Soundtrack({ project, replaceProject }) {
  const library = useListResource(loadTracks);
  const [saving, setSaving] = useState(false);
  const labels = trackOptionLabels(library.items);
  const select = (trackId) => {
    setSaving(true);
    setMediaReleaseTrack(project.id, trackId || null).then(replaceProject).catch(() => {}).finally(() => setSaving(false));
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
      onChange={(e) => setValue(e.target.value)}
      onBlur={() => { if (value.trim() !== (initial || '')) onSave(value.trim() || null); }}
      className="w-full sm:w-40 bg-port-bg border border-port-border rounded px-1.5 py-1 text-xs min-h-[44px] pointer-fine:sm:min-h-0 disabled:opacity-50" />
  );
}

/**
 * Release destinations: one card for where a release goes. Each platform you
 * post to (#9287) is one row: the per-release "include" checkbox, the account
 * you post as (a global setting, so a draft filled while signed in as someone
 * else is refused where the platform shows who is signed in), and how your
 * posts there were received across every project. Platforms you turned off
 * wait in a folded "More platforms" list, where turning one on moves it up.
 */
export default function PublishPlatformsPanel({ projectId, publishing, project, replaceProject }) {
  // Folded unless nothing is on yet, so the way to turn a platform on is visible.
  const [moreChoice, setMoreChoice] = useState(null);
  const { platforms, platformsError, retryPlatforms, history, setPlatform, enabledTargets, setTargetSkipped } = publishing;
  if (!platforms) {
    if (!platformsError) return null;
    // Outside PublishCard: a fold the director remembered for this card must not hide the failure.
    return (
      <section aria-label="Release destinations" className="rounded-lg border border-port-border bg-port-card p-3 text-xs">
        <ListLoadError what="release destinations" error={platformsError} onRetry={retryPlatforms} />
      </section>
    );
  }
  const on = PUBLISH_TARGETS.filter(({ target }) => platforms[target]?.enabled);
  const off = PUBLISH_TARGETS.filter(({ target }) => !platforms[target]?.enabled);
  const includedCount = on.filter(({ target }) => enabledTargets?.includes(target)).length;
  const moreOpen = moreChoice ?? !on.length;
  const songServices = ['suno', 'sunoHook', 'distrokid'].some(key => enabledTargets?.includes(key));
  return (
    <PublishCard projectId={projectId} cardId="destinations" label="Release destinations" icon={Globe}
      summary={on.length ? `${includedCount} of ${on.length} included` : 'None on yet'}>
      <p className="text-port-text-muted">
        Check where to prepare drafts for this release. You review and post each one yourself. Account names apply across all releases.
      </p>
      {on.length > 0 && (
        <ul className="divide-y divide-port-border">
          {on.map(({ target, label, accountPlaceholder }) => {
            const p = platforms[target] || {};
            const checked = enabledTargets?.includes(target) === true;
            return (
              <li key={target} className="py-1.5 flex flex-wrap items-center gap-2">
                <label className={`flex items-center gap-2 min-w-[9rem] min-h-[44px] cursor-pointer pointer-fine:sm:min-h-0 ${checked ? '' : 'text-port-text-muted'}`}>
                  <input type="checkbox" aria-label={`Include ${label}`} className="accent-port-accent" checked={checked}
                    onChange={(e) => setTargetSkipped(target, !e.target.checked)} />
                  <span className="font-medium">{label}</span>
                </label>
                <AccountInput key={`${target}-${p.account || ''}`} id={`mv-platform-${target}-account`} label={label} initial={p.account} placeholder={accountPlaceholder}
                  onSave={(account) => setPlatform(target, { account })} />
                <History h={history?.[target]} />
                <OverflowMenu label={`${label} options`}
                  items={[{ id: 'turn-off', label: `Turn off ${label} for all releases`, onSelect: () => setPlatform(target, { enabled: false }) }]} />
              </li>
            );
          })}
        </ul>
      )}
      {songServices && project?.source?.timelineId && <Soundtrack project={project} replaceProject={replaceProject} />}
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
    </PublishCard>
  );
}
