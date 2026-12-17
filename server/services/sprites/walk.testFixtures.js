// Shared fixtures for the walk.*.test.js suites (test-only helpers).

import { capSharpThreads } from './spriteTestFixtures.js';
import { createHash } from 'crypto';

export const restoreSharpThreads = capSharpThreads();

export const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');
