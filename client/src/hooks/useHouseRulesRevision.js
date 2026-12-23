/**
 * A number that grows whenever a house rule changes, here or on another machine.
 *
 * Use when: A panel shows the server's prompt preview and must read it again after a rule changed.
 */

import { useState } from 'react';
import { useSocketEvent } from './useSocketEvent';

export function useHouseRulesRevision() {
  const [revision, setRevision] = useState(0);
  useSocketEvent('production-rules:changed', () => setRevision((current) => current + 1));
  return revision;
}
