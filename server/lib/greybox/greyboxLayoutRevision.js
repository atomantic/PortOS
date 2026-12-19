/** Layout revision for the Catalog snapshot used by a motion guide. */

import { createHash } from 'node:crypto';
import { canonicalStringify } from '../objects.js';

export const greyboxLayoutRevision = (layout) => createHash('sha256').update(canonicalStringify(layout)).digest('hex');
