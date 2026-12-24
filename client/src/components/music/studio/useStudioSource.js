/**
 * `const setWritten = useStudioSource(source, reset)` keeps a studio editor's draft in step with the song's source.
 *
 * Use when: an editor holds a draft of something in the source and must stay the same element while the source changes,
 * so open parts and the keyboard keep their place. `reset(own)` runs in the render that brings a new source. `own` is
 * true for the source the editor passed to `setWritten`: its draft is already in there, and may have changed since.
 */

import { useState } from 'react';

export default function useStudioSource(source, reset) {
  const [seen, setSeen] = useState(source);
  const [written, setWritten] = useState(null);
  if (source !== seen) {
    setSeen(source);
    setWritten(null);
    reset(source === written);
  }
  return setWritten;
}
