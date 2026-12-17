// Keys on a persistent-mind capabilities record that are `true` without being
// a capability grant: the schema marker, the tool-exposure mode and the
// fail-closed corruption marker for the model allowlist.
const NON_GRANT_KEYS = new Set(['schemaVersion', 'toolExposureAllSchemas', 'taskModelAllowlistInvalid']);

export const countCapabilityGrants = (capabilities) =>
  Object.entries(capabilities || {}).filter(([key, value]) => value === true && !NON_GRANT_KEYS.has(key)).length;
