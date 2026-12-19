/**
 * Clears shared nav read snapshots when record or connect events make them stale.
 *
 * Kept apart from apiNavNames.js because that module is also imported by
 * non-browser graphs that have no socket or React packages installed.
 */

import { invalidateReads } from './apiCore.js';
import { subscribeSocketEvent } from '../hooks/useSocketEvent';

const invalidateUniverseNames = () => invalidateReads('/universe-builder/names');
const invalidateApps = () => invalidateReads('/apps');

subscribeSocketEvent('universe:changed', invalidateUniverseNames);
subscribeSocketEvent('apps:changed', invalidateApps);
// Reconnect reconciliation must read fresh data, not a pre-disconnect snapshot.
subscribeSocketEvent('connect', () => { invalidateUniverseNames(); invalidateApps(); });
