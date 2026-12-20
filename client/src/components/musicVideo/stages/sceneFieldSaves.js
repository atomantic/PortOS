// The field saves a shot has in flight, so a render that reads the stored shot waits for them.
// A prompt typed just before Generate is saved by the box's blur; the render route reads the
// stored prompt, so sending both at once could render, and bill, the previous text.
export function createSceneFieldSaves() {
  const pending = new Map();

  return {
    /** Registers `promise` as one of the shot's saves until it settles; returns it unchanged. */
    track(sceneId, promise) {
      const saves = pending.get(sceneId) || new Set();
      pending.set(sceneId, saves);
      saves.add(promise);
      const done = () => {
        saves.delete(promise);
        if (!saves.size && pending.get(sceneId) === saves) pending.delete(sceneId);
      };
      promise.then(done, done);
      return promise;
    },
    /** Resolves once the shot's saves in flight have settled; `undefined` when none are, so a render stays synchronous. */
    settled(sceneId) {
      const saves = pending.get(sceneId);
      return saves?.size ? Promise.allSettled([...saves]) : undefined;
    },
  };
}
