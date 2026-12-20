// A shot's takes on screen: this visit's auditions first, then the saved TAKE notes in script order.
export function shotChoices(shot, takes) {
  const audition = Object.hasOwn(takes, shot.sceneId) ? takes[shot.sceneId] : [];
  return [
    ...audition.map((item) => (item.file ? item : shot.takes.find((t) => t.src === item.src))).filter(Boolean),
    ...shot.takes.filter((item) => !audition.some((t) => t.src === item.src)),
  ];
}

// The cut uses each shot's first saved take. True when some shot shows a different take on screen.
export function hasUnsavedDefaultTake(scenes, takes) {
  return scenes.some((shot) => {
    const shown = shotChoices(shot, takes)[0];
    return shown ? Boolean(shown.file) || shown.src !== shot.takes[0]?.src : false;
  });
}
