/**
 * Detailed OpenAPI contracts layered over the exhaustive generated inventory.
 *
 * Each domain declares its operation metadata in `server/lib/apiContracts/`
 * (mirroring `server/lib/socketContracts/`). A contract here adds summaries,
 * responses, error codes and `x-portos-tool` annotations; request bodies and
 * queries a route validates directly are published from that route's own schema
 * by `apiContracts/routeInputs.js`, so a contract declares a request schema only
 * when the route graph cannot see it (a factory or multipart handler).
 */

import { BRAIN_API_CONTRACTS } from './apiContracts/brain.js';
import { COMMUNICATIONS_API_CONTRACTS } from './apiContracts/communications.js';
import { COS_API_CONTRACTS } from './apiContracts/cos.js';
import { CREATIVE_API_CONTRACTS } from './apiContracts/creative.js';
import { LOCAL_RUNTIME_API_CONTRACTS } from './apiContracts/localRuntimes.js';
import { MEDIA_API_CONTRACTS } from './apiContracts/media.js';
import { MUSIC_VIDEO_API_CONTRACTS } from './apiContracts/musicVideo.js';
import { SOFTWARE_API_CONTRACTS } from './apiContracts/software.js';
import { SYSTEM_API_CONTRACTS } from './apiContracts/system.js';
import { VOICE_API_CONTRACTS } from './apiContracts/voice.js';

const DOMAIN_CONTRACTS = [
  BRAIN_API_CONTRACTS,
  COMMUNICATIONS_API_CONTRACTS,
  COS_API_CONTRACTS,
  CREATIVE_API_CONTRACTS,
  LOCAL_RUNTIME_API_CONTRACTS,
  MEDIA_API_CONTRACTS,
  MUSIC_VIDEO_API_CONTRACTS,
  SOFTWARE_API_CONTRACTS,
  SYSTEM_API_CONTRACTS,
  VOICE_API_CONTRACTS,
];

// A path claimed by two domains would silently keep only the later spread.
const mergeDomains = (domains) => domains.reduce((merged, contracts) => {
  for (const path of Object.keys(contracts)) {
    if (Object.hasOwn(merged, path)) throw new Error(`API operation contract ${path} is declared by two domains`);
  }
  return Object.assign(merged, contracts);
}, {});

export const API_OPERATION_CONTRACTS = Object.freeze(mergeDomains(DOMAIN_CONTRACTS));

export const modeledApiOperationKeys = () => new Set(
  Object.entries(API_OPERATION_CONTRACTS).flatMap(([path, pathItem]) =>
    Object.keys(pathItem).map((method) => `${method.toUpperCase()} ${path}`)),
);
