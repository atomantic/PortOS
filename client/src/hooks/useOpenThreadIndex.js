// The open and waiting Brain threads, indexed by the record each one references. One read per mount,
// refreshed on `brain:threads:changed`; `index` is null until the threads have loaded.

import { useMemo } from 'react';
import { useSocketResource } from './useSocketResource';
import { listThreads } from '../services/apiBrainThreads.js';
import { indexThreadsByRecord } from '../lib/creativeProjectPhase.js';

const THREAD_EVENTS = ['brain:threads:changed'];
const fetchOpenThreads = () => listThreads({ status: 'open,waiting' }, { silent: true });

export default function useOpenThreadIndex() {
  const threads = useSocketResource(fetchOpenThreads, { events: THREAD_EVENTS });
  const index = useMemo(
    () => (Array.isArray(threads.data?.threads) ? indexThreadsByRecord(threads.data.threads) : null),
    [threads.data],
  );
  return { threads, index };
}
