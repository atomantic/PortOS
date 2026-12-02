/** Serialize package installation with checkout preparation across PortOS processes. */

import { createHash } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { maintenance } from '../../lib/maintenanceAdmission.js';
import { settleAdmissionEventually } from '../../lib/maintenanceSettlementRetry.js';

export async function withDependencyAdmission(directory, install, fn) {
  const checkout = await realpath(directory);
  const key = createHash('sha256').update(process.platform === 'win32' ? checkout.toLowerCase() : checkout).digest('hex');
  const installing = `install-packages-${key}`;
  const preparing = `prepare-agent-${key}`;
  // The file-backed maintenance journal checks and reserves in one transaction.
  // Multiple agents can prepare together; an install needs the checkout alone.
  const permit = maintenance.admit('app-operation', install ? installing : preparing, {
    continuation: true,
    refuseIf: operations => operations.some(op => op.kind === 'app-operation' &&
      (op.resource === installing || (install && op.resource === preparing))) &&
      'The checkout is busy with an agent launch or package installation. Retry when it finishes.',
  });
  try { return await fn(); }
  finally { await settleAdmissionEventually(permit, 'Managed checkout'); }
}
