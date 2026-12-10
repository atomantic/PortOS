import { PORTOS_APP_ID } from '../lib/appIdentity.js';
import { EIDOVERSE_PROCESS_NAME } from '../lib/eidoverse/eidoverseProcessIdentity.js';

export const canUseAppLifecycle = (app) => app.id !== PORTOS_APP_ID && !app.pm2ProcessNames?.includes(EIDOVERSE_PROCESS_NAME);
export const usesAppLifecycle = (app) => Boolean(app.lifecycle && canUseAppLifecycle(app));
export const usesAppPm2 = (app) => !usesAppLifecycle(app) && usesPm2(app.type);
export const NON_PM2_TYPES = new Set(['ios-native', 'macos-native', 'xcode', 'swift']);
export const usesPm2 = (type) => !NON_PM2_TYPES.has(type);
export const DESKTOP_TYPES = new Set(['desktop']);
export const isDesktopType = (type) => DESKTOP_TYPES.has(type);
