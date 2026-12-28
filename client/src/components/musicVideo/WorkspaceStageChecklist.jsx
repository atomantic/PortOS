import StageChecklist from '../ui/StageChecklist.jsx';
import { stageChecklist } from '../../lib/musicVideoStages.js';

export default function WorkspaceStageChecklist({
  activeStage, stageProject, productionReview, publish, publishStage, castSets,
  runChecklistAction, nextAction,
}) {
  const { publishBuildBlockedReason, publishKit } = publishStage;
  const items = stageChecklist(activeStage, stageProject, productionReview.readiness, publish);
  const checklist = (
    <StageChecklist
      items={items.map((item) => publishBuildBlockedReason && item.id === 'kit' && !item.done
        ? { ...item, detail: publishBuildBlockedReason } : item)}
      onAction={runChecklistAction}
      busy={castSets.busy || productionReview.busy || publishKit.building}
      onRevert={productionReview.revert}
      headerAnchor={nextAction?.kind === 'goto' ? nextAction.anchor : null}
    />
  );
  if (activeStage !== 'publish') return checklist;
  const remaining = items.filter(item => !item.done && !item.optional);
  if (!remaining.length) return null;
  return (
    <details>
      <summary className="cursor-pointer text-sm text-port-text-muted py-1">Release checklist · {remaining.length} remaining</summary>
      {checklist}
    </details>
  );
}
