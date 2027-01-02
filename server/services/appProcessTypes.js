import { PORTOS_APP_ID } from '../lib/appIdentity.js';
import { EIDOVERSE_PROCESS_NAME } from '../lib/eidoverse/eidoverseProcessIdentity.js';

export const canUseAppLifecycle = (app) => app.id !== PORTOS_APP_ID && !app.pm2ProcessNames?.includes(EIDOVERSE_PROCESS_NAME);
export const usesAppLifecycle = (app) => Boolean(app.lifecycle && canUseAppLifecycle(app));
export const usesAppPm2 = (app) => !usesAppLifecycle(app) && usesPm2(app.type);
export const NON_PM2_TYPES = new Set(['ios-native', 'macos-native', 'xcode', 'swift']);
// Repo types with no runnable server/UI process (coordination/tooling repos).
// Kept separate from NON_PM2_TYPES because NON_PM2_TYPES is also used as an
// Apple/Xcode predicate (Xcode controls, xed editor default, Swift workflows).
export const NON_RUNNABLE_TYPES = new Set(['tooling']);
export const usesPm2 = (type) => !NON_PM2_TYPES.has(type) && !NON_RUNNABLE_TYPES.has(type);
export const DESKTOP_TYPES = new Set(['desktop']);
export const isDesktopType = (type) => DESKTOP_TYPES.has(type);
