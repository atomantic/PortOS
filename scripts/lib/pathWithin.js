/**
 * Re-export pathWithin for repository tools that join paths inside a required directory.
 *
 * The root lib/pathWithin.js implementation is shared with the server. The test memo recognizes
 * imports from either location.
 */
export { pathWithin } from '../../lib/pathWithin.js';
