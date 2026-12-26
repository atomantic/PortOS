import { useCallback, useMemo, useRef, useState } from 'react';
import { filmFinished, footageReady, unattendedRunSetUp } from '../../../../server/lib/musicVideo/musicVideoStageSelection.js';
import { ART_DIRECTION_ANCHOR, FOOTAGE_OPTIONAL_MODES, openChangeRequests } from '../../lib/musicVideoStages.js';
import ArtDirectionPlanningForm from './ArtDirectionPlanningForm.jsx';
import ProductionApprovalCard from './ProductionApprovalCard.jsx';
import ProductionFeedbackHistory from './ProductionFeedbackHistory.jsx';
import StoryboardPlanningForm from './StoryboardPlanningForm.jsx';
import { useRenderOnFirstOpen } from './hooks/useRenderOnFirstOpen.js';
import { reviewAnchorStyle, reviewButtonClass as buttonClass } from './controlClasses.js';

const EMPTY = { cast: '', environments: '', visualLanguage: '', motionLanguage: '', guideArtifactId: null,
  lyricsMode: 'vocal', timingStatus: 'provisional', timingNotes: '', storyboard: [] };

function PlanningDisclosure({ stage, dirty, busy, onSave, children }) {
  // The planning form renders on first open; the art step's editor anchor sits inside it. The browser
  // owns subsequent toggles, even after the URL fragment changes.
  const anchors = stage === 'art' ? [ART_DIRECTION_ANCHOR] : null;
  const { rendered, foldProps } = useRenderOnFirstOpen({ ids: ['mv-review-planning', ...(anchors || [])] });
  const [initialOpen] = useState(() => window.location.hash === '#mv-review-planning');
  return <details id="mv-review-planning" tabIndex={-1} open={initialOpen || undefined} data-anchors={anchors?.join(' ')} {...foldProps} style={reviewAnchorStyle}>
    <summary className="cursor-pointer min-h-[44px] py-2 text-sm">{stage === 'art' ? 'Edit art direction and visual guide' : 'Edit storyboard shots'}</summary>
    {rendered && <div className="space-y-3">
      {children}
      <button type="button" className={buttonClass} disabled={!dirty || busy} onClick={onSave}>Save planning edits</button>
      {dirty && <p role="status" className="text-sm">Save edits before preparing, approving or rendering.</p>}
    </div>}
  </details>;
}

function OptionalStoryboardReview({ children }) {
  const [initialOpen] = useState(() => window.location.hash === '#mv-review-storyboard');
  const { rendered, foldProps } = useRenderOnFirstOpen({ open: initialOpen });
  return <details data-anchors="mv-review-storyboard" open={initialOpen || undefined} {...foldProps}>
    <summary className="cursor-pointer min-h-[44px] py-2 text-sm">Storyboard approval for unattended runs</summary>
    {rendered && children}
  </details>;
}

/**
 * One production approval, with its feedback and planning fields. The page
 * can own the planning state so unsaved edits survive a step switch.
 */
export default function ProductionReviewPanel({ project, review, onOpenArtifact, stage, planning = null, onNavigate = null, onSeek = null }) {
  // Two mounted steps can show the same form without sharing input IDs.
  const fieldId = useCallback(key => `mv-review-${project.id}-${stage}-${key}`, [project.id, stage]);
  const feedbackRef = useRef(null);
  const saved = project.productionReview?.draft || EMPTY;
  const [ownLocal, setOwnLocal] = useState(null);
  const [local, setLocal] = planning || [ownLocal, setOwnLocal];
  const draft = local || saved;
  const savedJson = useMemo(() => JSON.stringify(saved), [saved]);
  const dirty = useMemo(() => !!local && JSON.stringify(local) !== savedJson, [local, savedJson]);
  const ready = review.current === false ? null : review.readiness; // approvals require the current revision
  const blocked = dirty || review.busy || !ready;
  const openRequests = useMemo(() => openChangeRequests(project, stage), [project, stage]);

  const { storyboard, storyboardSource } = draft;
  const { scenes } = project;
  const plannedShots = ready?.storyboard.shots;
  const shots = useMemo(() => {
    if (stage !== 'storyboard' || storyboardSource === 'document') return storyboard;
    // A Board scene without a draft shot shows the shot the server derives for it.
    const boundScenes = new Set(storyboard.map(shot => shot.sceneId));
    return [...storyboard, ...(scenes || []).filter(scene => !boundScenes.has(scene.sceneId)).map(scene => ({
      id: scene.sceneId, sceneId: scene.sceneId, lyricCueIds: [], action: '', staging: '', camera: '', transition: '',
      ...plannedShots?.find(shot => shot.sceneId === scene.sceneId),
    }))];
  }, [stage, storyboard, storyboardSource, scenes, plannedShots]);

  const set = (key, value) => setLocal({ ...draft, [key]: value });
  const save = async () => { if (await review.save(draft)) setLocal(null); };
  const requestChanges = () => feedbackRef.current?.requestChanges();

  // A finish edit can stale a final without changing any shot. Self-drawn modes
  // skip the footage check entirely, so it cannot establish readiness for them.
  const foldApproval = stage === 'storyboard' && !project.storyboardReopenedAt && !openRequests.length
    && !unattendedRunSetUp(project) && (filmFinished(project)
      || (project.renderHistoryId && !FOOTAGE_OPTIONAL_MODES.has(project.composition?.mode) && footageReady(project)));
  const approval = <ProductionApprovalCard project={project} review={review} ready={ready} saved={saved} stage={stage} shots={shots}
    dirty={dirty} blocked={blocked} openRequests={openRequests} fieldId={fieldId} onRequestChanges={requestChanges}
    onOpenArtifact={onOpenArtifact} onNavigate={onNavigate} onSeek={onSeek} />;

  return <section id="mv-production-review" aria-label="Production review" className="space-y-3">
    {review.error && <p role="alert" className="text-port-error">{review.error}</p>}
    {foldApproval ? <OptionalStoryboardReview>{approval}</OptionalStoryboardReview> : approval}
    {dirty && <p role="status" className="text-sm">Save your planning edits before approving this revision.</p>}
    <ProductionFeedbackHistory ref={feedbackRef} project={project} review={review} ready={ready} stage={stage} fieldId={fieldId}
      blocked={blocked} openRequests={openRequests} />
    {stage !== 'proof' && <PlanningDisclosure stage={stage} dirty={dirty} busy={review.busy} onSave={save}>
      {stage === 'art' ? <ArtDirectionPlanningForm project={project} review={review} draft={draft} dirty={dirty} fieldId={fieldId}
        set={set} setLocal={setLocal} onOpenArtifact={onOpenArtifact} />
        : <StoryboardPlanningForm project={project} review={review} ready={ready} draft={draft} dirty={dirty} fieldId={fieldId}
          shots={shots} set={set} setLocal={setLocal} />}
    </PlanningDisclosure>}
  </section>;
}
