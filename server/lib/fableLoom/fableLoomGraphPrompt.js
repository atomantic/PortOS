/**
 * `describeGraphForPrompt`: a FableLoom episode graph as compact text for the LLM stages.
 */

import { asArray } from '../arrayUtils.js';
import { isNonBlankStr } from '../textUtils.js';
import { inheritsProtagonistPresence, resolveFableLoomProtagonistPresence } from './fableLoomPlayback.js';

const presenceFlag = (node, loom) => {
  const presence = resolveFableLoomProtagonistPresence(node, loom);
  if (!presence) return null;
  return `PROTAGONIST ${presence === 'offscreen' ? 'OFF' : 'ON'}-SCREEN${inheritsProtagonistPresence(node, loom) ? ', INHERITED' : ''}`;
};

/**
 * Render an episode graph as compact text for LLM prompts (generation context,
 * play turns, and the story review). One block per node:
 *
 *   [n1] Title (START) (ENDING: label)
 *   prose…
 *   Image: … / Video: … / Camera movement: …
 *   -> path t1 to [n2] intent "search the wreck" (triggers: poke around; investigate) (leads to: a hidden hold)
 *
 * Pass `loom` so that the audience connection and the protagonist's presence read as the rest of the
 * story reads them. A presence that the scene only takes from the story's rules is marked as inherited.
 *
 * `proseLimit` truncates each node's prose and prompts so a large graph stays inside the
 * stage's context window.
 */
export function describeGraphForPrompt(episode, {
  proseLimit = 400, loom = null,
} = {}) {
  const nodes = asArray(episode?.nodes);
  const lines = [];
  for (const node of nodes) {
    const flags = [
      node.id === episode?.startNodeId ? 'START' : null,
      node?.isEnding ? `ENDING${isNonBlankStr(node?.endingLabel) ? `: ${node.endingLabel}` : ''}` : null,
      node?.isEnding ? null : (node?.playbackMode === 'cut' ? 'AUTO CUT' : 'DECISION LOOP'),
      loom?.participationMode === 'helper'
        ? (node?.audienceConnection === 'connected' ? 'AUDIENCE CONNECTED' : 'AUDIENCE DISCONNECTED')
        : null,
      presenceFlag(node, loom),
    ].filter(Boolean);
    lines.push(`[${node.id}] ${node.title || 'Untitled scene'}${flags.length ? ` (${flags.join(') (')})` : ''}`);
    const prose = typeof node.prose === 'string' ? node.prose.trim() : '';
    if (prose) lines.push(prose.length > proseLimit ? `${prose.slice(0, proseLimit)}…` : prose);
    for (const [label, prompt] of [['Image', node.imagePrompt], ['Video', node.videoPrompt]]) {
      if (isNonBlankStr(prompt)) lines.push(`${label}: ${prompt.length > proseLimit ? `${prompt.slice(0, proseLimit)}…` : prompt}`);
    }
    if (isNonBlankStr(node.cameraMovement)) lines.push(`Camera movement: ${node.cameraMovement}`);
    for (const tr of asArray(node.transitions)) {
      const triggers = asArray(tr?.triggers).filter(isNonBlankStr);
      lines.push(`-> path ${tr?.id} to [${tr?.targetNodeId}] intent "${tr?.intent || ''}"${triggers.length ? ` (triggers: ${triggers.join('; ')})` : ''}${isNonBlankStr(tr?.description) ? ` (leads to: ${tr.description})` : ''}`);
    }
    lines.push('');
  }
  return lines.join('\n').trim();
}
