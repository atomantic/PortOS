/**
 * The Film owner adapter for the shared development-file components
 * (components/devArtifacts/devArtifactAdapter.js): a Writers Room work's
 * Development library, served by `/api/writers-room/works/:id/development`.
 */

import { Box, FileText, Film, Image as ImageIcon, Map as MapIcon, Network, Shirt } from '../icons';
import { filmDevelopmentFileUrl } from '../../services/apiFilmDevelopment.js';

export const FILM_DEVELOPMENT_KIND_LABELS = {
  map: 'Map',
  plan: 'Plan',
  diagram: 'Diagram',
  reference: 'Reference',
  comparison: 'Comparison',
  viewer: 'Interactive viewer',
  other: 'Other',
};

const KIND_ICONS = { map: MapIcon, plan: FileText, diagram: Network, reference: Shirt, comparison: Film, viewer: Box, other: ImageIcon };

export const filmDevelopmentAdapter = (workId) => ({
  ownerId: workId,
  fileUrl: (artifactId, version = null, options) => filmDevelopmentFileUrl(workId, artifactId, version, options),
  kindLabels: FILM_DEVELOPMENT_KIND_LABELS,
  kindIcons: KIND_ICONS,
  accept: '.png,.jpg,.jpeg,.svg,.md,.mp4,.html,.htm',
  idPrefix: 'film-dev',
  pdf: false,
  markdown: 'render',
  versionReview: true,
  zoomableImages: true,
  canDownload: true,
  removePrompt: 'Move all versions to Removed? They stay on disk and can be restored.',
});
