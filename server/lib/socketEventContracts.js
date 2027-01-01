/** Runtime-backed payload contract registry for modeled Socket.IO events. */

import { APPS_SOCKET_CONTRACTS } from './socketContracts/apps.js';
import { BRAIN_SOCKET_CONTRACTS } from './socketContracts/brain.js';
import { BROWSER_LIVE_SOCKET_CONTRACTS } from './socketContracts/browserLive.js';
import { CATALOG_SOCKET_CONTRACTS } from './socketContracts/catalog.js';
import { COMMUNICATIONS_SOCKET_CONTRACTS } from './socketContracts/communications.js';
import { COS_SOCKET_CONTRACTS } from './socketContracts/cos.js';
import { CREATIVE_SOCKET_CONTRACTS } from './socketContracts/creative.js';
import { EIDOVERSE_SOCKET_CONTRACTS } from './socketContracts/eidoverse.js';
import { FABLE_LOOM_SOCKET_CONTRACTS } from './socketContracts/fableLoom.js';
import { GENERATED_PREVIEW_SOCKET_CONTRACTS } from './socketContracts/generatedPreview.js';
import { HOSTED_SOCKET_CONTRACTS } from './socketContracts/hosted.js';
import { MEDIA_SOCKET_CONTRACTS } from './socketContracts/media.js';
import { MUSIC_VIDEO_SOCKET_CONTRACTS } from './socketContracts/musicVideo.js';
import { PERSONAL_SOCKET_CONTRACTS } from './socketContracts/personal.js';
import { READINESS_SOCKET_CONTRACTS } from './socketContracts/readiness.js';
import { SOFTWARE_SOCKET_CONTRACTS } from './socketContracts/software.js';
import { SYNC_SOCKET_CONTRACTS } from './socketContracts/sync.js';
import { TERMINAL_SOCKET_CONTRACTS } from './socketContracts/terminal.js';
import { USAGE_SOCKET_CONTRACTS } from './socketContracts/usage.js';
import { VOICE_SOCKET_CONTRACTS } from './socketContracts/voice.js';
import { VOICE_TURN_SOCKET_CONTRACTS } from './socketContracts/voiceTurns.js';

export const SOCKET_EVENT_CONTRACTS = Object.freeze({
  ...APPS_SOCKET_CONTRACTS,
  ...BRAIN_SOCKET_CONTRACTS,
  ...BROWSER_LIVE_SOCKET_CONTRACTS,
  ...CATALOG_SOCKET_CONTRACTS,
  ...COMMUNICATIONS_SOCKET_CONTRACTS,
  ...COS_SOCKET_CONTRACTS,
  ...CREATIVE_SOCKET_CONTRACTS,
  ...EIDOVERSE_SOCKET_CONTRACTS,
  ...FABLE_LOOM_SOCKET_CONTRACTS,
  ...GENERATED_PREVIEW_SOCKET_CONTRACTS,
  ...HOSTED_SOCKET_CONTRACTS,
  ...MEDIA_SOCKET_CONTRACTS,
  ...MUSIC_VIDEO_SOCKET_CONTRACTS,
  ...PERSONAL_SOCKET_CONTRACTS,
  ...READINESS_SOCKET_CONTRACTS,
  ...SOFTWARE_SOCKET_CONTRACTS,
  ...SYNC_SOCKET_CONTRACTS,
  ...TERMINAL_SOCKET_CONTRACTS,
  ...USAGE_SOCKET_CONTRACTS,
  ...VOICE_SOCKET_CONTRACTS,
  ...VOICE_TURN_SOCKET_CONTRACTS,
});

const SOCKET_DIRECTIONS = new Set(['client-to-server', 'server-to-client']);

export const socketEventContractDirections = (entry) => {
  if (!entry || typeof entry !== 'object') return [];
  if (typeof entry.direction === 'string') return [entry.direction];
  return Object.keys(entry).filter((dir) => SOCKET_DIRECTIONS.has(dir) && entry[dir]?.direction === dir);
};

export const socketEventContract = (event, direction) => {
  const entry = SOCKET_EVENT_CONTRACTS[event];
  if (!entry) return null;
  if (typeof entry.direction === 'string') return entry.direction === direction ? entry : null;
  const directed = SOCKET_DIRECTIONS.has(direction) ? entry[direction] : null;
  return directed?.direction === direction ? directed : null;
};
