import { useState } from 'react';
import { PUBLISH_TARGETS } from '../musicVideo/publish/PublishPostingPanel.jsx';
import { listTrackSummaries } from '../../services/apiTracks.js';
import { setMediaReleaseTrack } from '../../services/apiImageVideo.js';
import { trackOptionLabels } from '../../lib/trackOptionLabels.js';
import useListResource from '../../hooks/useListResource.js';
import ListLoadError from '../ui/ListLoadError.jsx';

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

export default function ReleaseDestinations({ project, publishing, replaceProject }) {
  const choices = PUBLISH_TARGETS.filter(({ target }) => publishing.platforms?.[target]?.enabled);
  if (!choices.length) return null;
  const songServices = ['suno', 'sunoHook', 'distrokid'].some(key => publishing.enabledTargets?.includes(key));
  return (
    <section aria-label="Release destinations" className="space-y-2 rounded-lg border border-port-border bg-port-card p-3 text-xs">
      <h3 className="text-sm font-medium">Release destinations</h3>
      <p className="text-port-text-muted">Choose where to prepare drafts for this release. You review and post each one yourself. Change account defaults in “Where you post”.</p>
      <div className="flex flex-wrap gap-x-2 gap-y-1">
        {choices.map(({ target, label }) => {
          const checked = publishing.enabledTargets?.includes(target) === true;
          return (
            <label key={target} className={`flex min-h-11 cursor-pointer items-center gap-2 rounded-md border px-3 pointer-fine:sm:min-h-8 ${checked ? 'border-port-accent/50 bg-port-accent/10' : 'border-port-border text-port-text-muted'}`}>
              <input type="checkbox" aria-label={`Include ${label}`} className="accent-port-accent" checked={checked}
                onChange={e => publishing.setTargetSkipped(target, !e.target.checked)} />
              {label}
            </label>
          );
        })}
      </div>
      {songServices && project?.source?.timelineId && <Soundtrack project={project} replaceProject={replaceProject} />}
    </section>
  );
}
