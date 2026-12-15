/** Own the local continuity frame directory and serialize extraction with orphan cleanup. */

import { join } from 'node:path';
import { createMutex } from '../../lib/asyncMutex.js';
import { withBackupAssetPublication } from '../../lib/backupSnapshotBoundary.js';
import { PATHS } from '../../lib/fileUtils.js';

export const reportFrameDirectory = () => join(PATHS.data, 'continuity-audits');

const withFrameLock = createMutex();
export const withContinuityFrameMutation = work => withBackupAssetPublication(() => withFrameLock(work));
