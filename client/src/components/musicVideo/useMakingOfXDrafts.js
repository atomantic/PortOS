/**
 * Making-Of X thread drafts: fills multi-part Making-Of threads (text + per-part
 * images/videos) in the PortOS Browser and follows tab lifecycle over Socket.IO,
 * through the same draft hook as the publish drafts.
 */

import useBrowserDrafts from '../../hooks/useBrowserDrafts.js';
import {
  discardMusicVideoMakingOfXDraft,
  getMusicVideoMakingOfXDrafts,
  prepareMusicVideoMakingOfXDraft,
} from '../../services/apiMusicVideo.js';

const MAKING_OF_X_DRAFTS = {
  event: 'music-video:making-of-draft',
  slotKey: 'postId',
  list: getMusicVideoMakingOfXDrafts,
  prepare: prepareMusicVideoMakingOfXDraft,
  discard: discardMusicVideoMakingOfXDraft,
  failMessage: 'Failed to fill X draft',
};

export default function useMakingOfXDrafts({ projectId } = {}) {
  return useBrowserDrafts(projectId, MAKING_OF_X_DRAFTS);
}
