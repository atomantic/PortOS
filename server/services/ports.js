import { findAvailablePorts } from '../lib/platform.js';
import { getReservedPorts } from './apps.js';

// Managed-app band from docs/PORTS.md; 5553-5569 belongs to PortOS itself.
// Allocation overflows past the end (see allocatePorts) but never below the start.
export const DEFAULT_PORT_RANGE_START = 5570;
const DEFAULT_PORT_RANGE_END = 5599;
const PORT_OVERFLOW = 100;

/**
 * Allocate N ports, preferring the managed band and overflowing just past it.
 * Skips listeners, ports reserved by registered apps, and browser-blocked ports.
 */
export async function allocatePorts(count = 1, excludedPorts = []) {
  const reservedPorts = await getReservedPorts();
  return findAvailablePorts(
    DEFAULT_PORT_RANGE_START,
    DEFAULT_PORT_RANGE_END + PORT_OVERFLOW,
    count,
    undefined,
    [...reservedPorts, ...excludedPorts]
  );
}
