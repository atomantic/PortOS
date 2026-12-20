import { sortByLabel } from '../../lib/sortByLabel.js';
import { useSearchParams } from '../../lib/router/index.js';
import { listMusicVideoProjectPicker } from '../../services/apiMusicVideo.js';
import { MUSIC_VIDEO_FILING_PARAM, withoutMusicVideoShot } from '../../lib/musicVideoFiling.js';
import useListResource from '../../hooks/useListResource.js';
import ListLoadError from '../ui/ListLoadError.jsx';

// Module-level so the hook's fetcher identity is stable across renders.
const fetchProjects = () => listMusicVideoProjectPicker({ limit: 100 }, { silent: true }).then((page) => page?.items || []);

/**
 * "For music video" picker on the Image Gen and Video Gen forms: the render
 * also lands in the picked video's collection, with or without a shot. The
 * pick lives in the URL (`musicVideo`), set too by a handoff from one of the
 * video's clips, so the form sends what the picker shows.
 */
export default function MusicVideoFilingSelect({ id = 'media-gen-music-video', disabled = false }) {
  const [searchParams, setSearchParams] = useSearchParams();
  const value = searchParams.get(MUSIC_VIDEO_FILING_PARAM) || '';
  const { items: projects, state, error, retry } = useListResource(fetchProjects);
  const pick = (projectId) => setSearchParams((previous) => {
    // A shot belongs to the video it was named under, so a new pick drops it.
    const next = withoutMusicVideoShot(previous);
    if (projectId) next.set(MUSIC_VIDEO_FILING_PARAM, projectId);
    return next;
  }, { replace: true });
  if (state === 'error') return <ListLoadError what="music videos" error={error} onRetry={retry} />;
  if (!value && projects.length === 0) return null;
  const listed = projects.some((project) => project.id === value);
  return (
    <div className="flex min-w-0 items-center gap-2">
      <label htmlFor={id} className="shrink-0 text-xs text-gray-400">Music video <span className="text-gray-500">(Optional)</span></label>
      <select id={id} value={value} onChange={(e) => pick(e.target.value)} disabled={disabled}
        title="Also keep this render in the music video's collection"
        className="min-w-0 flex-1 bg-port-bg border border-port-border rounded px-2 py-1 text-sm min-h-[44px] pointer-fine:sm:min-h-0">
        <option value="">None</option>
        {value && !listed && <option value={value}>This music video</option>}
        {sortByLabel(projects, (project) => project.name || 'Untitled').map((project) => <option key={project.id} value={project.id}>{project.name || 'Untitled'}</option>)}
      </select>
    </div>
  );
}
