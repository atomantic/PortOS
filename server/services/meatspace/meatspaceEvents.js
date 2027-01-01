import { EventEmitter } from 'node:events';

// Invalidation metadata only: personal health records never travel on this bus.
export const meatspaceEvents = new EventEmitter();
const COLLECTION_RESOURCES = {
  profile: ['overview', 'alcohol', 'calendar'],
  alcoholDrinks: ['alcohol'],
  nicotineEntries: ['nicotine'],
  bodyEntries: ['body'],
  bloodTests: ['blood'],
  epigeneticTests: ['epigenetic'],
  eyeExams: ['eyes'],
  healthMetrics: ['bloodPressure'],
};
export function invalidateMeatspace(resources) {
  if (resources.length) meatspaceEvents.emit('changed', { resources: [...new Set(resources)] });
}
/** The stored profile changed, by a local save or by a sync. */
export function notifyMeatspaceProfileChange() {
  meatspaceEvents.emit('death-clock:changed', {});
  invalidateMeatspace(COLLECTION_RESOURCES.profile);
}
export function invalidateMortalLoomChanges(before, after) {
  const resources = Object.entries(COLLECTION_RESOURCES)
    .filter(([key]) => JSON.stringify(before?.[key]) !== JSON.stringify(after?.[key]))
    .flatMap(([, affected]) => affected);
  invalidateMeatspace(resources);
  // The dashboard and ambient countdowns listen only for this one, and the
  // local-write emit fires before the synced profile is patched.
  if (resources.includes('overview')) meatspaceEvents.emit('death-clock:changed', {});
}
