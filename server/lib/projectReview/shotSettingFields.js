/** The fields of `shotFinishingSchema` that change the picture or sound of the cut, so a review can suggest them. The others only shape a later render. */
export const SHOT_SETTING_FIELDS = Object.freeze([
  'filmLook', 'transitionIn', 'transitionOut', 'transitionInPlacement', 'transitionOutPlacement', 'wipeIn', 'wipeOut',
  'glitches', 'cutEffect', 'textEffect', 'speedFps', 'reverse', 'holdLastFrame', 'mirror', 'framing', 'clipStartSec', 'clipVolume',
]);
