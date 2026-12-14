import {
  DOCKER_CONTAINMENT_LIMIT_RULES, DOCKER_CONTAINMENT_MAX_EXTRA_HOSTS, DOCKER_CONTAINMENT_NODE_MAJOR_PATTERN,
  isDigestPinnedImage, isEgressHostname,
} from '../../../../server/lib/dockerContainment/settingsRules.js';

export const LIMIT_LABELS = {
  cpus: 'CPUs',
  memoryMb: 'Memory (MB)',
  pids: 'Process limit',
  wallTimeoutMinutes: 'Wall timeout (minutes)',
};

export function readContainmentForm({ dockerContainment: settings }) {
  return {
    limits: Object.fromEntries(Object.keys(LIMIT_LABELS).map((key) => [key, String(settings?.limits?.[key] ?? '')])),
    extraEgressHosts: (settings?.extraEgressHosts ?? []).join('\n'),
    imageOverrides: Object.entries(settings?.imageOverrides ?? {}).map(([major, ref]) => `${major}=${ref}`).join('\n'),
  };
}

const lines = (value) => value.split('\n').map((line) => line.trim()).filter(Boolean);

export function parseContainmentForm(values) {
  const errors = {};
  const limits = {};
  for (const [key, { min, max, integer }] of Object.entries(DOCKER_CONTAINMENT_LIMIT_RULES)) {
    const input = values.limits[key].trim();
    if (!input) continue;
    const value = Number(input);
    if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(input) || !Number.isFinite(value) || value < min || value > max || (integer && !Number.isInteger(value))) {
      errors[key] = `Enter ${integer ? 'a whole number' : 'a number'} from ${min} to ${max}.`;
    } else {
      limits[key] = value;
    }
  }

  const extraEgressHosts = lines(values.extraEgressHosts).map((host) => host.toLowerCase());
  if (extraEgressHosts.length > DOCKER_CONTAINMENT_MAX_EXTRA_HOSTS || !extraEgressHosts.every(isEgressHostname)) {
    errors.extraEgressHosts = `Enter up to ${DOCKER_CONTAINMENT_MAX_EXTRA_HOSTS} DNS hostnames with no scheme, port, path or IP address.`;
  }

  const imageOverrides = {};
  for (const line of lines(values.imageOverrides)) {
    const [major, ref, extra] = line.split('=').map((part) => part.trim());
    if (extra !== undefined || !DOCKER_CONTAINMENT_NODE_MAJOR_PATTERN.test(major) || !isDigestPinnedImage(ref)) {
      errors.imageOverrides = 'Use NODE_MAJOR=IMAGE@sha256:DIGEST with a 64-character lowercase hexadecimal digest.';
      break;
    }
    if (Object.hasOwn(imageOverrides, major)) {
      errors.imageOverrides = `Node ${major} already has an image override.`;
      break;
    }
    imageOverrides[major] = ref;
  }
  return { data: { limits, extraEgressHosts, imageOverrides }, errors };
}
