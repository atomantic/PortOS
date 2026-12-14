/** Schema for the machine-local Docker containment resource, egress and image settings. */

import { z } from '../schema/index.js';
import {
  DOCKER_CONTAINMENT_LIMIT_RULES, DOCKER_CONTAINMENT_MAX_EXTRA_HOSTS, DOCKER_CONTAINMENT_NODE_MAJOR_PATTERN,
  isDigestPinnedImage, isEgressHostname,
} from './settingsRules.js';

const limit = ({ min, max, integer }) => {
  const range = z.number().min(min).max(max);
  return (integer ? range.int() : range).optional();
};

/**
 * Limits, extra egress hosts and image overrides. Host-control: an override
 * picks the image untrusted code runs in and extra hosts widen install
 * egress; like every settings write, it needs operator authority
 * (`hostControlRouteGate`).
 */
export const dockerContainmentSettingsSchema = z.object({
  limits: z.object({
    cpus: limit(DOCKER_CONTAINMENT_LIMIT_RULES.cpus),
    memoryMb: limit(DOCKER_CONTAINMENT_LIMIT_RULES.memoryMb),
    pids: limit(DOCKER_CONTAINMENT_LIMIT_RULES.pids),
    wallTimeoutMinutes: limit(DOCKER_CONTAINMENT_LIMIT_RULES.wallTimeoutMinutes),
  }).strict().optional(),
  extraEgressHosts: z.array(z.string().trim().toLowerCase().refine(isEgressHostname, 'must be a DNS host name (no scheme, port, path or IP literal)')).max(DOCKER_CONTAINMENT_MAX_EXTRA_HOSTS).optional(),
  imageOverrides: z.record(
    z.string().regex(DOCKER_CONTAINMENT_NODE_MAJOR_PATTERN, 'keys are Node major versions'),
    z.string().refine(isDigestPinnedImage, 'must be an image reference pinned by @sha256 digest'),
  ).optional(),
}).strict();
