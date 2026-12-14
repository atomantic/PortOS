/** Browser-safe validation rules shared by Docker containment settings and the container runtime. */

export const DOCKER_CONTAINMENT_LIMIT_RULES = Object.freeze({
  cpus: { min: 0.5, max: 64, integer: false, defaultValue: 2 },
  memoryMb: { min: 512, max: 65_536, integer: true, defaultValue: 4096 },
  pids: { min: 64, max: 32_768, integer: true, defaultValue: 1024 },
  wallTimeoutMinutes: { min: 1, max: 240, integer: true },
});
export const DOCKER_CONTAINMENT_DEFAULT_TIMEOUT_MINUTES = Object.freeze({ install: 20, validate: 30 });
export const DOCKER_CONTAINMENT_MAX_EXTRA_HOSTS = 50;
export const DOCKER_CONTAINMENT_NODE_MAJOR_PATTERN = /^\d{1,3}$/;

const DIGEST_IMAGE_RE = /^[a-z0-9][a-z0-9._/:-]{0,200}@sha256:[a-f0-9]{64}$/;
const HOSTNAME_RE = /^(?=.{1,253}$)(?!-)[a-z0-9-]{1,63}(?<!-)(?:\.(?!-)[a-z0-9-]{1,63}(?<!-))+$/;

export const isEgressHostname = (host) => typeof host === 'string' && HOSTNAME_RE.test(host) && !/^\d+(\.\d+)*$/.test(host);
export const isDigestPinnedImage = (ref) => typeof ref === 'string' && DIGEST_IMAGE_RE.test(ref);
