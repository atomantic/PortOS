/** A lane's mix group, level and pan, shared by the plain and compiled Synth headers so their names and ranges match. */

import { CommitSlider } from './DawFields';

export default function DawLaneMixControls({ lane, groups, onChange, before = null, after = null }) {
  return (
    <>
      {(before || after || groups.length > 0) && (
        <div className="flex items-center gap-1">
          {before}
          {groups.length > 0 && (
            <select aria-label={`${lane.name} mix group`} className="min-h-7 min-w-0 flex-1 rounded border border-port-border bg-port-bg px-1 text-[10px] pointer-coarse:min-h-11"
              value={lane.groupId ?? ''} onChange={(event) => onChange({ groupId: event.target.value || null })}>
              <option value="">Master</option>
              {groups.map((group) => <option key={group.id} value={group.id}>{group.name}</option>)}
            </select>
          )}
          {after}
        </div>
      )}
      <CommitSlider label={`${lane.name} level`} value={lane.gainDb} defaultValue={0} min={-60} max={12} step={0.5}
        format={(db) => `${db > 0 ? '+' : ''}${db}`} onCommit={(gainDb) => onChange({ gainDb })} />
      <CommitSlider label={`${lane.name} pan`} value={lane.pan} defaultValue={0} min={-1} max={1} step={0.05}
        format={(pan) => (pan === 0 ? 'C' : `${pan < 0 ? 'L' : 'R'}${Math.round(Math.abs(pan) * 100)}`)} onCommit={(pan) => onChange({ pan })} />
    </>
  );
}
