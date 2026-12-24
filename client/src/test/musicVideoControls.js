/**
 * Music Video controls that both the page suites and the component suites reach. No mocks here, so a
 * component suite can import it; `musicVideoPageMocks.jsx` re-exports these for the page suites.
 */
import { locator } from './locator.js';

export const modalDialog = locator('Role', 'dialog');
export const renderRegion = locator('Role', 'region', { name: 'Render' });
export const addButton = locator('Role', 'button', { name: 'Add' });
export const alertBox = locator('Role', 'alert');
export const cancelButton = locator('Role', 'button', { name: 'Cancel' });
export const clipPromptField = locator('Role', 'textbox', { name: 'Clip prompt' }, renderRegion);
export const closeShotButton = locator('Role', 'button', { name: 'Close shot' }, modalDialog);
export const nextShotButton = locator('Role', 'button', { name: 'Next shot' });
export const retryButton = locator('Role', 'button', { name: 'Retry' });
export const searchReadout = locator('TestId', 'search');
export const storyboardThumbnails = locator('LabelText', 'Storyboard thumbnails');
