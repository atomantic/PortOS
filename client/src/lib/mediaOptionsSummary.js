/**
 * Pure summary-bar builder for MediaOptionsDisclosure.
 *
 * Returns concise plain-text labels for active non-default overrides so users
 * can spot active model, resolution, style, LoRA, peer, or shot-filing changes
 * while Options is collapsed.
 */
export function buildMediaOptionsSummary({
  model = null,
  resolution = null,
  stylePreset = null,
  universeStyle = null,
  loraCount = 0,
  remotePeer = null,
  filmShot = null,
  musicVideoShot = null,
} = {}) {
  const items = [];
  if (model) items.push(String(model));
  if (resolution) items.push(String(resolution));
  if (universeStyle) items.push(String(universeStyle));
  if (stylePreset) items.push(String(stylePreset));
  if (loraCount > 0) items.push(`${loraCount} ${loraCount === 1 ? 'LoRA' : 'LoRAs'}`);
  if (remotePeer) items.push(`Peer: ${remotePeer}`);
  if (filmShot?.shotId) items.push(`Film shot ${filmShot.shotId}`);
  if (musicVideoShot?.sceneId) items.push(`MV shot ${musicVideoShot.sceneId}`);
  else if (musicVideoShot?.projectId) items.push('Music video');
  return items;
}
