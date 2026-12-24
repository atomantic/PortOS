import { getNavPageForPath } from '../../lib/navManifest.js';

// The Image page probes the model picked there, so its install button matches the failed render.
export const imagePage = () => getNavPageForPath('/media/image')?.breadcrumb || 'the image generation page';
