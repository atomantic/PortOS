/**
 * The shape of the keys PortOS generates for its local model servers, and the one rule that hides them.
 *
 * Every key carries the same prefix so any text that could echo a launch line (PM2 output, an error that
 * quotes argv, a command result) can be redacted without knowing which server it came from.
 */

import { randomBytes } from 'node:crypto';

export const newLocalServerKey = () => `portos-local-${randomBytes(24).toString('hex')}`;

export const redactLocalServerKeys = (text) => (typeof text === 'string'
  ? text.replace(/portos-local-[0-9a-f]{48}/g, '[REDACTED]')
  : text);
