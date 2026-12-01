import ToggleChip from '../ui/ToggleChip.jsx';
import { MUSIC_VIDEO_AUTOMATION_TOOLS } from '../../lib/musicVideoAutomation.js';

const GROUPS = [['image', 'Image'], ['video', 'Video'], ['code', 'Code']];

/** The automation tools as toggle chips in their Image / Video / Code groups; a metered tool is marked `$`. */
export default function AutomationToolChips({ idPrefix, picked, onToggle }) {
  return (
    <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
      {GROUPS.map(([group, label]) => (
        <div key={group} className="border border-port-border rounded p-2 min-w-0">
          <div className="text-[11px] uppercase tracking-wide text-port-text-muted mb-1">{label}</div>
          <div className="flex flex-wrap gap-1.5">
            {MUSIC_VIDEO_AUTOMATION_TOOLS.filter((t) => t.group === group).map((tool) => (
              <ToggleChip
                key={tool.id}
                id={`${idPrefix}-tool-${tool.id}`}
                label={tool.metered ? `${tool.label} $` : tool.label}
                hint={tool.metered ? 'Spends money or remote quota' : undefined}
                checked={picked.has(tool.id)}
                onToggle={() => onToggle(tool.id)}
              />
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}
