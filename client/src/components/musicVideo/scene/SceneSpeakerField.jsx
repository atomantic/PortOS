/**
 * Intended speaker / singer input for lip-sync performance shots.
 * Music-driven shots follow the whole mix and do not render this input.
 */
export default function SceneSpeakerField({ scene, performance, fieldId, onEditLocal, onSave, setSpeakerDirty, setSpeakerSaving }) {
  if (!performance || scene.performanceStyle === 'music') return null;
  return (
    <div className="flex flex-wrap items-center gap-2 text-xs">
      <label htmlFor={fieldId('speaker')}>Speaker / singer</label>
      <input
        id={fieldId('speaker')}
        value={scene.performanceSpeaker || ''}
        maxLength={120}
        onChange={(e) => { setSpeakerDirty(true); onEditLocal(scene.sceneId, { performanceSpeaker: e.target.value }); }}
        onBlur={(e) => {
          setSpeakerSaving(true);
          Promise.resolve(onSave(scene.sceneId, { performanceSpeaker: e.target.value || null }))
            .then((saved) => setSpeakerDirty(saved === false), () => setSpeakerDirty(true))
            .finally(() => setSpeakerSaving(false));
        }}
        className="bg-port-bg border border-port-border rounded px-2 py-1"
        placeholder="Intended singer"
      />
    </div>
  );
}
