/** Private, review-only proposals. This module cannot enqueue a render. */
import { createHash } from 'node:crypto';
import { ServerError } from '../../lib/errorHandler.js';
import { addNotificationOnce, getPendingRenderProposalRecord, NOTIFICATION_TYPES } from '../notifications.js';

const TYPE = NOTIFICATION_TYPES.MIND_RENDER_PROPOSAL;

export async function proposeMindRender({ kind, backend, prompt, accountId, remoteId }) {
  const content = prompt.trim();
  if (!['image', 'video'].includes(kind) || !content || content.length > 3000) {
    throw new ServerError('A render proposal needs a kind and a short prompt.', { status: 400 });
  }
  // Per saved post; for standalone drafts the same prompt should not create a new card on retry.
  const proposalId = createHash('sha256').update(JSON.stringify(
    accountId && remoteId ? [accountId, remoteId] : [kind, content],
  )).digest('hex');
  const notification = await addNotificationOnce('proposalId', proposalId, {
    type: TYPE,
    title: kind === 'image' ? 'Mind proposed an image' : 'Mind proposed a video',
    description: 'Review or edit the prompt in Media Gen, choose a provider, and start the render yourself. No quota has been used.',
    link: `/media/${kind}?mindRenderProposal=${proposalId}`,
    metadata: { proposalId, kind, backend, prompt: content },
  });
  return { status: notification.actionCompleted === true ? 'already-reviewed' : 'proposed', proposalId, kind: notification.metadata.kind, backend: notification.metadata.backend, link: '/review' };
}

export async function getMindRenderProposal(id) {
  const row = /^[a-f0-9]{64}$/.test(id) ? await getPendingRenderProposalRecord(id) : null;
  if (!row) throw new ServerError('This render proposal is no longer pending.', { status: 404, code: 'MIND_RENDER_PROPOSAL_NOT_FOUND' });
  const { kind, backend, prompt } = row.metadata;
  return { kind, backend, prompt };
}
