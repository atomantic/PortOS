/**
 * Owner adapters for the shared development-file components (DevArtifactsPanel,
 * DevArtifactDrawer, DevArtifactPreview). The components know artifacts,
 * versions, notes and review; an adapter supplies what depends on the owner:
 *
 *   fileUrl(artifactId, version, { download })  the owner's sandboxed file route
 *   kindLabels / kindIcons / accept             what the owner may import
 *   idPrefix                                    DOM id namespace
 *   pdf                                         HTML sheets print to PDF (Music Video only)
 *   markdown: 'text' | 'render'                 iframe as plain text, or rendered without HTML
 *   versionReview                               notes and verdicts address the shown version
 *   zoomableImages                              fit/zoom controls for maps and diagrams
 *   canDownload                                 offer the original as a download
 */

import { FileText, Film, Image as ImageIcon, LayoutGrid, Users } from '../icons';
import { musicVideoDevArtifactFileUrl } from '../../services/apiMusicVideo.js';

export const DEV_ARTIFACT_KIND_LABELS = {
  'cast-sets': 'Cast & Sets',
  animatic: 'Animatic',
  treatment: 'Treatment',
  storyboard: 'Storyboard',
  other: 'Other',
};

const KIND_ICONS = { 'cast-sets': Users, animatic: Film, treatment: FileText, storyboard: LayoutGrid, other: ImageIcon };

export const musicVideoDevArtifactAdapter = (projectId) => ({
  ownerId: projectId,
  fileUrl: (artifactId, version = null, options) => musicVideoDevArtifactFileUrl(projectId, artifactId, version, options),
  kindLabels: DEV_ARTIFACT_KIND_LABELS,
  kindIcons: KIND_ICONS,
  accept: '.html,.htm,.md,.mp4,.png,.jpg,.jpeg',
  idPrefix: 'mv-dev',
  pdf: true,
  markdown: 'text',
  versionReview: false,
  zoomableImages: false,
  canDownload: false,
});
