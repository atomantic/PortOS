/**
 * How long a World Builder scene's film has to be to show its directed shots. Pure: the
 * server grows the film to it on save, and the Direct tab says so beforehand.
 */
// What the last shot gets on screen after it starts.
const LAST_SHOT_SECONDS = 2;

/** The whole seconds `shots` (`[{ start }]`) need; 0 without shots. */
export const shotsSeconds = (shots = []) => (shots.length ? Math.ceil(Math.max(...shots.map((shot) => shot.start)) + LAST_SHOT_SECONDS) : 0);
