import WorldDirectTab from './WorldDirectTab.jsx';
import WorldSceneFilm from './WorldSceneFilm.jsx';
import WorldSceneTab from './WorldSceneTab.jsx';
import { useWorldScene } from './useWorldScene.js';

/**
 * Shared Scene and Direct workspace: loads the scene once and keeps the film preview
 * mounted in a sticky side pane across tab switches.
 */
export default function WorldSceneWorkspace({ tab, project, layout, places, action, times, direction, setDirection, directBrief, onSaved }) {
  const sceneState = useWorldScene(project);
  const { data: scene, filmId, error } = sceneState;
  const content = tab === 'scene'
    ? <WorldSceneTab project={project} sceneState={sceneState} layout={layout} places={places} action={action} times={times} onSaved={onSaved} />
    : <WorldDirectTab project={project} sceneState={sceneState} draft={direction} setDraft={setDirection} {...directBrief} onSaved={onSaved} />;

  if (!filmId) return content;

  const arranged = (scene?.anchors || []).length > 0;
  return (
    <div className="@container min-w-0">
      <div className="grid max-w-[86rem] grid-cols-1 gap-6 @[58rem]:grid-cols-[minmax(36rem,1fr)_minmax(20rem,28rem)] @[58rem]:items-start">
        <div className="min-w-0">{content}</div>
        <aside aria-label="Scene preview" className="order-first min-w-0 @[58rem]:order-none @[58rem]:sticky @[58rem]:top-0">
          <WorldSceneFilm project={project} scene={scene} sceneError={error} filmId={filmId} arranged={arranged} onSaved={onSaved} />
        </aside>
      </div>
    </div>
  );
}
