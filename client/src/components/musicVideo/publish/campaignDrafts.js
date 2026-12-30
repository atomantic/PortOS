/** Build manual campaign draft starters from saved release copy and explicitly selected making-of evidence. */

import { isFinalRenderStale } from '../../../lib/musicVideoStageProgress.js';

export const CAMPAIGN_ROLES = [
  { id: 'release', label: 'Release', guidance: 'Introduce the film in its own native video post. Use your saved X release hook or write a new introduction.' },
  { id: 'craft', label: 'Visual craft', guidance: 'Show how one visual decision came together. Choose a strong first image, then supporting process, reference or comparison images.' },
  { id: 'receipt', label: 'Proof / receipt', guidance: 'Show a concrete production artifact, before/after result or verified making-of note. Use only evidence you can stand behind.' },
  { id: 'discussion', label: 'Discussion', guidance: 'Invite a specific conversation about the work. A text-only question or one relevant image is enough.' },
];

const supportedImage = /\.(?:png|jpe?g|webp|gif)$/i;
const safeRef = ref => typeof ref === 'string' && ref.length <= 256 && !/[/\\:\0]/.test(ref) && supportedImage.test(ref);

export function campaignImage(ref) {
  if (!safeRef(ref)) return null;
  return { kind: 'image', ref, filename: ref, mediaUrl: `/data/images/${encodeURIComponent(ref)}`, altText: '' };
}

export function campaignEvidence(project) {
  const items = project?.makingOfStory?.items;
  return (Array.isArray(items) ? items : []).filter(item => item && item.kind !== 'video' && item.kind !== 'note' && safeRef(item.assetId));
}

export function campaignMaster(project) {
  if (!project?.renderHistoryId || isFinalRenderStale(project)) return null;
  const ref = project.renderHistoryId;
  return { kind: 'video', ref, filename: project.source?.filename || `${ref}.mp4`, mediaUrl: `/api/video-gen/history/${encodeURIComponent(ref)}/file` };
}

export function campaignStarters(project) {
  const copy = project?.publishKit?.copy?.x;
  const title = [project?.songTitle, project?.name].find(value => typeof value === 'string' && value.trim()) || '';
  const hook = typeof copy?.hook === 'string' ? copy.hook : '';
  return Object.fromEntries(CAMPAIGN_ROLES.map(({ id }) => [id, {
    body: id === 'release' ? (hook || title) : '', attachments: [], saved: null, error: '',
  }]));
}

// Copy text is always user-written or quoted from explicit saved evidence. No generated claims.
export function campaignPayload(role, draft, accountId, project) {
  const attachments = role === 'release' ? [campaignMaster(project)].filter(Boolean) : draft.attachments;
  return {
    accountId, body: draft.body.trim(), pillar: 'Creative work',
    format: role === 'release' ? 'Native video' : attachments.length ? 'Images' : 'Text',
    hookType: CAMPAIGN_ROLES.find(item => item.id === role)?.label,
    attachments: attachments.map(({ kind, ref, altText }) => ({ kind, ref, ...(kind === 'image' && altText?.trim() ? { altText: altText.trim() } : {}) })),
  };
}
