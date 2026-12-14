// Resolves legacy routes and stored sidebar paths using the full navigation manifest.

import { NAV_COMMANDS } from '../../../server/lib/navManifest.js';
import { migrateLegacyNavPath } from './navWorkingSet.js';
import { previousPathRedirects } from './previousPaths.js';

const redirects = new Map(previousPathRedirects(NAV_COMMANDS).map((redirect) => [redirect.from, redirect]));

export const getPreviousPathRedirect = (from) => redirects.get(from);
export const migrateStoredNavPath = (path) => migrateLegacyNavPath(path, NAV_COMMANDS);
