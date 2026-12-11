/** Maps resident setup refusal codes to the steps required to connect. */
export const RESIDENT_SETUP_STEPS = new Map([
  ['EIDOVERSE_WORLD_ENROLLMENT_REQUIRED', 'enrollment'],
  ['EIDOVERSE_WORLD_GRANT_REQUIRED', 'access to be granted'],
  ['EIDOVERSE_WORLD_PROJECTION_GRANT_REQUIRED', 'projection access to be granted'],
]);
