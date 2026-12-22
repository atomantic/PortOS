/**
 * Lets the app registry announce a cadence edit without importing the scheduler.
 * The park module registers itself when the scheduler loads it. apps.js must not
 * import it, even lazily: that pulls the CoS task graph into the closure of every
 * module that reads an app (the browser suites' CI selection, #25289).
 */

let restamper = null;

/** @param {(appId: string, taskTypes: string[]) => Promise<boolean>} fn */
export function registerParkRestamper(fn) {
  restamper = fn;
}

/** @returns {Promise<boolean>} true when any park moved; false with no scheduler loaded. */
export async function restampRegisteredParks(appId, taskTypes) {
  return restamper ? restamper(appId, taskTypes) : false;
}
