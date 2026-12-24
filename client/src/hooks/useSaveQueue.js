/**
 * `useSaveQueue(saved, send)` shows each change of a form at once and sends the saves one after another.
 *
 * Use when: a form saves each control as it changes, with a text field that saves on blur. The tap
 * that leaves the field also presses the next control, so a control that is off during the blur
 * save never gets the press. Keep every control on and let the presses queue here.
 */
import { useRef, useState } from 'react';

/**
 * @param {object|null|undefined} saved - the stored value as last read from the server. A new
 *   identity replaces what this form knows from its own saves.
 * @param {(patch: object, current: object|null|undefined) => Promise<object|null>} send - saves
 *   `patch` over `current`, the stored value with every earlier save in it. Resolves the new stored
 *   value, or null after it reported a failure. Must not reject.
 * @returns {{ value: object|null|undefined, save: (change: (current: object|null|undefined) => object) => Promise<boolean>, saving: boolean }}
 *   `value` is the stored value with the waiting changes over it. `change` answers the patch for the
 *   value it is given, so a failed save never travels with a later one. `save` starts at once when
 *   nothing is waiting and resolves whether the change was stored.
 */
export function useSaveQueue(saved, send) {
  const known = useRef({ saved, value: saved });
  if (known.current.saved !== saved) known.current = { saved, value: saved };
  const [waiting, setWaiting] = useState([]);
  const tail = useRef(null);

  const save = (change) => {
    const entry = { change };
    setWaiting((list) => [...list, entry]);
    const run = async () => {
      const current = known.current.value;
      const stored = await send(change(current), current);
      if (stored) known.current = { ...known.current, value: stored };
      setWaiting((list) => list.filter((other) => other !== entry));
      if (tail.current === done) tail.current = null;
      return Boolean(stored);
    };
    const done = tail.current ? tail.current.then(run) : run();
    tail.current = done;
    return done;
  };

  const value = waiting.reduce((current, { change }) => ({ ...current, ...change(current) }), known.current.value);
  return { value, save, saving: waiting.length > 0 };
}
