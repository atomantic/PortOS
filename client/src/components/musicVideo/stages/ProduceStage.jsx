import BoardStage from './BoardStage.jsx';
import ShotTimingTools from '../shot/ShotTimingTools.jsx';
import ShotSheetPanel from '../shot/ShotSheetPanel.jsx';
import RouteMapsPanel from '../RouteMapsPanel.jsx';
import ContactSheetButton from '../ContactSheetButton.jsx';
import OvernightRendersPanel from '../OvernightRendersPanel.jsx';
import StageSection from '../StageSection.jsx';
import { GenerationActions } from '../ProjectActionGroups.jsx';
import ShotStatusStrip from '../shot/ShotStatusStrip.jsx';
import MusicVideoShotTests from '../shot/MusicVideoShotTests.jsx';
import CompositionPanel from '../CompositionPanel.jsx';
import { isLayeredComposition } from '../../../lib/musicVideoLayers.js';
import { FOOTAGE_OPTIONAL_MODES } from '../../../lib/musicVideoStages.js';

/**
 * Shots: the scene board, where each shot's still and clip are made, the shot timing tools (folded),
 * the footage tools for making
 * many at once, then the composition over them. A render style that draws its
 * own picture (code, document, Eidoverse, Blender film) keeps the footage tools folded, since
 * footage is optional there. The approvals sit at the bottom of the page (the
 * storyboard, and the animated proof only while a production run's pilot or
 * open feedback needs it); the autopilot and production runs live in Project
 * settings › Autopilot.
 *
 * A Blender film is made in its own panel, so the composition leads the step
 * there, under the live preview of the film, and the scene board (its shots
 * mirrored from the film scripts) follows.
 */
export default function ProduceStage({ board }) {
  const { project, locked, videoSettings, sceneMedia } = board;
  const mode = project.composition?.mode || 'concat';
  const footageOptional = FOOTAGE_OPTIONAL_MODES.has(mode);
  const hasScenes = (project.scenes || []).length > 0;
  const composition = (
    <section id="mv-composition" aria-label="Composition" className="min-w-0 space-y-2">
      <h4 className="text-sm font-medium">Composition</h4>
      <CompositionPanel board={board} />
    </section>
  );
  return (
    <div className="min-w-0 space-y-3">
      {mode === 'blender' && composition}
      {hasScenes && <ShotSheetPanel board={board} />}
      {hasScenes && <RouteMapsPanel board={board} />}
      <BoardStage board={board} />
      <ShotTimingTools board={board} />
      <fieldset disabled={locked} className="min-w-0 space-y-3">
          <StageSection id="mv-generation" title="Footage" defaultOpen={!footageOptional}
            summary={footageOptional ? 'Optional for this render style: frames and clips the composition can use' : 'Make the frames and clips each shot still needs'}>
            {hasScenes && (
              <ShotStatusStrip projectId={project.id} scenes={project.scenes} ctx={{
                project,
                layered: isLayeredComposition(project),
                footageOptional,
                lipSyncBackend: videoSettings.audioReactiveSelected ? 'local' : videoSettings.settings.backend,
                songDurationSec: project.audioAnalysis?.durationSec ?? null,
                failed: sceneMedia.failedScenes,
                inFlight: { frame: sceneMedia.genScenes, endFrame: sceneMedia.genEndFrameScenes, video: sceneMedia.genVideoScenes },
                songReview: project.songRevision?.sceneReview || null,
                videoSettings: videoSettings.settings,
              }} />
            )}
            {hasScenes && <MusicVideoShotTests projectId={project.id} scenes={project.scenes} />}
            <div className="flex justify-end"><ContactSheetButton onOpen={board.openContactSheet} /></div>
            <GenerationActions project={project} videoSettings={videoSettings} sceneMedia={sceneMedia} onEditServices={() => board.openSettings('project')} />
            {hasScenes && <OvernightRendersPanel project={project} models={videoSettings.models || []} />}
          </StageSection>
      </fieldset>
      {mode !== 'blender' && composition}
    </div>
  );
}
