/**
 * What this install renders video with, read once from the server.
 *
 * `useVideoContext(enabled)` → `{ context, error, retry }`. `context` is null until it is read, and holds its
 * local models, `usableBackends` (the providers that can render now) and `defaultBackend` (the one Auto stands for).
 *
 * Use when: A picker or hint needs to know which video backends are set up. The server decides that from saved
 * credentials, which settings do not carry.
 */

import useListResource from './useListResource';
import { getVideoGenModelContext } from '../services/apiImageVideo.js';

const readContext = () => getVideoGenModelContext({ silent: true }).then((context) => [context]);

export default function useVideoContext(enabled = true) {
  const { items: [context = null], state, error, retry } = useListResource(readContext, { enabled });
  return { context, error: state === 'error' ? error : null, retry };
}
