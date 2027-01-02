// What the shot editor and the docked inspector both hand to the shared take bin and clip timing bar.

import { takeRoles } from './FilmFrameRole.jsx';

/** `ShotTakeBin` items. `durationOf(src)` adds a measured length to a tile; without it a tile shows none. */
export const filmTakeItems = ({ choices, activeTake, previewing, frameRoles, posterFile, takeModels, inlineRender, shotId, durationOf }) => {
  const rendered = inlineRender?.clipJobs?.recentCompleted;
  return choices.map((item, idx) => ({
    key: `${item.src || item.name}-${idx}`,
    name: item.name,
    src: item.src,
    file: item.file,
    video: Boolean(item.video),
    active: Boolean(!item.file && activeTake?.src && item.src === activeTake.src),
    previewing: item === previewing,
    review: item.review ?? null,
    rehearsal: Boolean(item.rehearsal),
    local: Boolean(item.file),
    poster: Boolean(posterFile && item.filename === posterFile),
    roles: takeRoles(item, frameRoles),
    durationSec: item.src ? durationOf?.(item.src) ?? null : null,
    raw: item,
    newlyRendered: Boolean(item.filename && rendered?.shotId === shotId && rendered.filename === item.filename),
    rendererLabel: item.video ? takeModels?.get(item.filename) : null,
  }));
};

/** The shot's saved clip settings, and the handlers that save them, as `ShotClipTimingBar` takes them. */
export const filmClipTimingProps = (shot, savedFinishing, onPatchFinishing) => {
  const patch = (key, value) => onPatchFinishing(shot.sceneId, { [key]: value });
  return {
    startSec: savedFinishing?.clipStartSec ?? 0,
    speedFps: savedFinishing?.speedFps ?? 0,
    reverse: savedFinishing?.reverse === true,
    mirror: savedFinishing?.mirror === true,
    holdLastFrame: savedFinishing?.holdLastFrame === true,
    clipVolume: savedFinishing?.clipVolume ?? 0,
    screenTravel: savedFinishing?.screenTravel ?? null,
    onChangeStartSec: (value) => patch('clipStartSec', value),
    onChangeSpeedFps: (value) => patch('speedFps', value || null),
    onChangeReverse: (value) => patch('reverse', value),
    onChangeMirror: (value) => patch('mirror', value),
    onChangeHoldLastFrame: (value) => patch('holdLastFrame', value),
    onScreenTravelChange: (value) => patch('screenTravel', value),
  };
};

// A saved take as a repair pin's media. Film takes record no request, so every request field stays unknown.
export const repairTake = (take, version) => (take && !take.file && take.filename
  ? { kind: take.video ? 'clip' : 'still', id: take.filename, label: take.name, request: {}, version } : null);
