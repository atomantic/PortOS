// Only verified immutable media bytes establish a replacement for automatic
// deletion. Probe once per exact file identity; cache only successful proofs.
import { lstat } from 'node:fs/promises';
import { probeDecodedVideoGeometry } from '../../../lib/ffmpeg/probe.js';

const identities = new Map();
const MAX_PROOFS = 2048;
const identity = info => info?.isFile() && info.size > 0
  ? [info.dev, info.ino, info.size, info.mtimeMs, info.ctimeMs].join(':') : null;
const fileIdentity = path => path ? lstat(path).then(identity, () => null) : null;

export async function verifiedRenderFile(path) {
  const before = await fileIdentity(path);
  if (!before) return null;
  const cached = identities.get(path);
  if (cached?.identity === before) return cached;
  const geometry = await probeDecodedVideoGeometry(path);
  if (!geometry || await fileIdentity(path) !== before) return null;
  const proof = { path, identity: before, geometry };
  identities.delete(path);
  identities.set(path, proof);
  if (identities.size > MAX_PROOFS) identities.delete(identities.keys().next().value);
  return proof;
}

export const renderProofCurrent = async proof => !!proof && await fileIdentity(proof.path) === proof.identity;
export const sameDecodedRender = (a, b) => a && b && a.width === b.width && a.height === b.height
  && a.numFrames === b.numFrames && Math.abs(a.fps - b.fps) < 0.001
  && Math.abs(a.durationSec - b.durationSec) <= 1 / a.fps + 0.001;
export const segmentReplacementMatches = (geometry, plan, segment) => !!geometry
  && geometry.width === plan.width && geometry.height === plan.height
  && geometry.numFrames === segment.frames && Math.abs(geometry.fps - plan.fps) < 0.001
  && Math.abs(geometry.durationSec - segment.frames / plan.fps) <= 1 / plan.fps + 0.001;
