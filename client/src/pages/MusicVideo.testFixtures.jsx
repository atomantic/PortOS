import { openStage as openPageStage, openProject as openPageProject } from '../test/musicVideoPageMocks.jsx';

// Keep cold transforms out of interaction waits for the tests that enter these stages.
const stagePreloads = {
  produce: () => import('../components/musicVideo/stages/ProduceStage.jsx'),
  review: () => import('../components/musicVideo/stages/ReviewStage.jsx'),
};

async function openStage(stage, selectFirstScene) {
  await stagePreloads[stage]?.();
  return openPageStage(stage, selectFirstScene);
}

async function openProject(project, stage, phase) {
  await stagePreloads[stage]?.();
  return openPageProject(project, stage, phase);
}

export {
  openProject,
  openStage,
  stagePreloads,
};
