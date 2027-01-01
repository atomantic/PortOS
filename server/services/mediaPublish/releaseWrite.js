// Serialize a master's first release save with its retirement, including the file and history checks.
import { createRecordWriteQueue } from '../../lib/fileWriteQueue.js';

export const withReleaseWrite = createRecordWriteQueue();
