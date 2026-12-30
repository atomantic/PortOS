// Imported shots keep their stable IDs for media, edits and soundtrack cues.
// Use their current cut number in tight spaces. Keep authored names visible.
const imported = /^mvs-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}(?:-|$)/i;
export function filmShotLabel({ sceneId, number }) {
  return number && imported.test(sceneId) ? String(number) : sceneId;
}
