/**
 * Series Autopilot — step dispatch table (#2842 split of seriesAutopilot.js).
 * Maps a resolved step kind onto the runner that executes it.
 */

import { runArcVerify } from './arcVerify.js';
import { runBeatContinuity } from './beatContinuity.js';
import { runCharacterFoundation, runFoundationGate } from './foundationGate.js';
import { runBeats, runText } from './childRuns.js';
import { runScriptVerify, runEditorial, runReverseOutlineRefresh, runEditorialChecksPass, runEditorialHealthGate } from './editorialSteps.js';
import { runCanonVerify, runVisualDraft, runProduceTeaser } from './visualSteps.js';
import { runRevisionCycle } from './revisionSteps.js';
import { runUnlockPass } from './unlockPass.js';
import { runGenerateArc, runRepairArcStructure, runGenerateEpisodes } from './arcSteps.js';

export async function dispatchStep(sId, step, record) {
  switch (step.kind) {
    case 'unlockLocks':
      return runUnlockPass(sId, record);
    case 'characterFoundation':
      return runCharacterFoundation(sId, record);
    case 'generateArc':
      return runGenerateArc(sId, record);
    case 'repairArcStructure':
      return runRepairArcStructure(sId, record);
    case 'generateEpisodes':
      return runGenerateEpisodes(sId, step, record);
    case 'verifyArcSpine':
      return runArcVerify(sId, record, { spineOnly: true });
    case 'verifyArc':
      return runArcVerify(sId, record);
    case 'beatSheet':
      return runBeats(sId, step.seasonId, record);
    case 'beatContinuity':
      return runBeatContinuity(sId, record);
    case 'foundationGate':
      return runFoundationGate(sId, record);
    case 'pilotDraft':
    case 'textStages':
      // New pages must receive their own final review, even when the opening
      // already passed the earlier developmental checkpoint.
      record.runState.editorialReviewed = false;
      return runText(sId, step.issueId, record);
    case 'pilotReview': {
      const result = await runEditorial(sId, record);
      if (!result?.pause && !result?.canceled) record.runState.pilotReviewed = true;
      return result;
    }
    case 'scriptVerify':
      return runScriptVerify(sId, step.issueId, record);
    case 'editorialReview':
      return runEditorial(sId, record);
    case 'reverseOutline':
      return runReverseOutlineRefresh(sId, record);
    case 'editorialChecks':
      return runEditorialChecksPass(sId, record);
    case 'editorialHealthGate':
      return runEditorialHealthGate(sId, record);
    case 'revisionCycle':
      return runRevisionCycle(sId, record);
    case 'canonVerify':
      return runCanonVerify(sId, record, step.issueId);
    case 'visualDraft':
      return runVisualDraft(sId, step.issueId, record);
    case 'produceTeaser':
      return runProduceTeaser(sId, step.issueId, record);
    default:
      return {};
  }
}
