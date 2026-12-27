import { useSearchParams } from '../../lib/router/index.js';
import { shotCodeRefCovers } from '../../../../server/lib/musicVideo/musicVideoShotCode.js';
import { LazyProjectReviewDrawer } from '../projectReview/ProjectReviewButton.jsx';
import { requestCodeLocation } from './code/codeDrafts.js';
import { shotNamer } from './shot/shotCardHelpers.js';

/**
 * Request review of the open project. `?review=` says that it is open and what it looks at:
 * `video`, `code` for the code behind every shot, or a shot's id for that shot's code. The drawer that
 * opens last lies on top, so on a page opened with others in its address this one waits for them (`ready`).
 */
export default function MusicVideoReview({ project, ready }) {
  const [searchParams, setSearchParams] = useSearchParams();
  const subject = searchParams.get('review');
  const lookAt = (id) => setSearchParams((prev) => {
    const next = new URLSearchParams(prev);
    if (id) next.set('review', id); else next.delete('review');
    return next;
  }, { replace: !!id });
  const openCodeLocation = ({ path, line }) => {
    requestCodeLocation(project.id, path, line);
    const activeScene = subject && subject !== 'video' && subject !== 'code'
      ? (project.scenes || []).find((scene) => scene.sceneId === subject)
      : null;
    const inActiveScene = !!activeScene?.code?.files?.some((ref) => shotCodeRefCovers(ref, path));
    setSearchParams((prev) => {
      const next = new URLSearchParams(prev);
      next.delete('review');
      if (!inActiveScene) next.set('mvPanel', 'code');
      return next;
    });
  };
  const { shotName, playOrder } = shotNamer(project);
  const coded = (project.scenes || []).filter((scene) => scene.code?.files?.length).sort((a, b) => playOrder(a) - playOrder(b));
  const subjects = coded.length || subject === 'code' ? [
    { id: 'video', label: 'The whole video' },
    { id: 'code', label: 'The code of all shots', scope: { type: 'code' } },
    ...coded.map((scene) => ({ id: scene.sceneId, label: `Code of ${shotName(scene)}`, scope: { type: 'code', sceneId: scene.sceneId } })),
  ] : null;
  return (
    <LazyProjectReviewDrawer open={ready && subject !== null} onClose={() => lookAt(null)} kind="music-video" targetId={project.id} title={project.name}
      subjects={subjects} subject={subject} onSubject={lookAt} onOpenCodeLocation={openCodeLocation} />
  );
}
