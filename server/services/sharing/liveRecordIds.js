/**
 * Each federated kind's UNCAPPED live-id source (default args exclude
 * tombstoned/deleted). Shared by the tombstone sweep's orphan base-hash pass and
 * the conflict journal's "record deleted" label. A kind absent from this map is
 * unknown: the sweep keeps its keys and the journal does not label it.
 */

import { listLiveIds as listLiveUniverseIds } from '../universeBuilder.js';
import { listLiveIds as listLiveSeriesIds } from '../pipeline/series.js';
import { listIssueIds } from '../pipeline/issues.js';
import { listCollections } from '../mediaCollections.js';
import { listAuthorIds } from '../authors/index.js';
import { listArtistIds } from '../artists/index.js';
import { listAlbumIds } from '../albums/index.js';
import { listTrackIds } from '../tracks/index.js';
import { listProjectIds } from '../creativeDirector/local.js';
import { listProjectIds as listMusicVideoProjectIds } from '../musicVideo/projects/projects.js';
import { listBoardIds } from '../moodBoard/index.js';
import { listLiveIds as listLiveLoomIds } from '../fableLoom/store.js';
import { listWorkIdsForSync, listFolderIdsForSync, listExerciseIdsForSync } from '../writersRoom/sync.js';
import { listCommissionFeedbackIdsForSync } from '../creativeCommissions/feedbackStore.js';
import { listCommissionIdsForSync } from '../creativeCommissions/store.js';
import { listDeckIdsForSync } from '../decks.js';
import { listStoryboardIdsForSync } from '../storyboards/index.js';

// `listIssueIds` (not `listIssues`) because the latter caps at 1000: a capped
// source would report a live record beyond the cap as missing and the sweep
// would strip its base hash, silently disabling conflict detection for it.
//
// universe/series/fableLoom read id-only projections (`listLiveIds` — a SQL
// `WHERE deleted = FALSE`, or the file-backend hydrate+filter twin) instead of
// the full-record listers: the sweep runs every tick and almost never finds
// anything to strip, so it must not pay for every universe/series/loom body
// (#6851). mediaCollection is file-backed with `deleted` living inside the
// record, so there's no cheaper live projection — it still hydrates.
export const LIVE_ID_LISTERS = Object.freeze({
  universe: () => listLiveUniverseIds(),
  series: () => listLiveSeriesIds(),
  issue: () => listIssueIds(),
  mediaCollection: async () => (await listCollections()).map((r) => r.id),
  author: () => listAuthorIds(),
  artist: () => listArtistIds(),
  album: () => listAlbumIds(),
  track: () => listTrackIds(),
  creativeDirectorProject: () => listProjectIds(),
  musicVideoProject: () => listMusicVideoProjectIds(),
  moodBoard: () => listBoardIds(),
  fableLoom: () => listLiveLoomIds(),
  writersRoomWork: () => listWorkIdsForSync(),
  writersRoomFolder: () => listFolderIdsForSync(),
  writersRoomExercise: () => listExerciseIdsForSync(),
  commissionFeedback: () => listCommissionFeedbackIdsForSync(),
  creativeCommission: () => listCommissionIdsForSync(),
  deck: () => listDeckIdsForSync(),
  storyboard: () => listStoryboardIdsForSync(),
});
