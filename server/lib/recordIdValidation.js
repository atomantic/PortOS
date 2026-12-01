/** Build a record ID assertion shared by file and PostgreSQL store facades. */

import { ServerError } from './errorHandler.js';

export function createIdValidator(storeName, pattern) {
  return id => {
    if (typeof id !== 'string' || !pattern.test(id)) {
      throw new ServerError(`${storeName}: invalid record id — must match ${pattern}`, { status: 400, code: 'INVALID_RECORD_ID' });
    }
  };
}
