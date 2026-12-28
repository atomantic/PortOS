import { useId } from 'react';
import { X } from '../icons';
import AutoSizeTextarea from '../ui/AutoSizeTextarea';
import { VIDEO_CUE_GROUPS, VIDEO_CUE_GROUP_IDS, pickVideoCue, videoCueSent } from '../../../../server/lib/video/videoPromptCues.js';

function CueGroup({ group, cues, onChange, mode }) {
  const { label, cues: options, textOnlyByDefault } = VIDEO_CUE_GROUPS[group];
  const selectId = useId();
  const pick = cues[group];
  const sent = videoCueSent(group, cues, mode);
  const withheld = Boolean(pick) && !sent;

  // Choosing replaces the slot (never stacks) and starts from the preset wording; the text is then editable.
  const choose = (id) => onChange({ ...cues, [group]: pickVideoCue(group, id) });
  const edit = (text) => onChange({ ...cues, [group]: { ...pick, text } });

  return (
    <div className="min-w-0 space-y-1">
      <div className="flex items-center justify-between">
        <label htmlFor={selectId} className="text-xs font-medium text-gray-400">{label} cue</label>
        {pick && (
          <button type="button" onClick={() => choose('')} className="text-[10px] pointer-coarse:min-h-11 text-gray-500 hover:text-port-error flex items-center gap-0.5" title={`Clear ${label.toLowerCase()} cue`}>
            <X className="w-3 h-3" /> Clear
          </button>
        )}
      </div>
      <select
        id={selectId}
        value={pick?.id || ''}
        onChange={(e) => choose(e.target.value)}
        className="w-full bg-port-bg border border-port-border rounded-lg px-2 py-2 text-sm text-white focus:outline-hidden focus:border-port-accent"
      >
        <option value="">None</option>
        {options.map((cue) => <option key={cue.id} value={cue.id}>{cue.label}</option>)}
      </select>
      {pick && (
        <AutoSizeTextarea
          aria-label={`${label} cue wording`}
          value={pick.text}
          onChange={(e) => edit(e.target.value)}
          rows={2}
          className="w-full bg-port-bg border border-port-border rounded-lg px-3 py-2 text-xs text-white focus:outline-hidden focus:border-port-accent"
        />
      )}
      {withheld && textOnlyByDefault && (
        <label className="flex items-center gap-2 text-[11px] text-port-warning">
          <input type="checkbox" checked={Boolean(cues.lookWithImage)} onChange={(e) => onChange({ ...cues, lookWithImage: e.target.checked })} />
          Not sent with a starting image. Send it anyway to change the look of the frame.
        </label>
      )}
    </div>
  );
}

/**
 * Opt-in Look and Motion prompt cues (#25115). Picks persist across mode switches; the Look pick is
 * withheld from a starting-image job until the user ticks the explicit override.
 */
export default function VideoGenCuePicker({ cues, onChange, mode }) {
  return (
    <div className="grid min-w-0 grid-cols-1 gap-3 @5xl/video-form:grid-cols-2" aria-label="Look and motion cues">
      {VIDEO_CUE_GROUP_IDS.map((group) => <CueGroup key={group} group={group} cues={cues} onChange={onChange} mode={mode} />)}
    </div>
  );
}
