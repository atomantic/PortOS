import { ChevronDown, ChevronRight, ClipboardCheck, Wand2 } from '../icons';
import Pill from '../ui/Pill';
import { CHECK_IN_STATUS_CONFIG, CHECK_IN_DOT_COLORS } from './goalConstants';
import { formatDateNumeric } from '../../lib/formatters';
import { DefaultModelRunsOn } from '../models/DefaultModelWidget';

function CheckInList({ label, items }) {
  if (!items?.length) return null;
  return (
    <div className="text-[10px] text-gray-400">
      <span className="text-gray-500">{label}</span>
      <ul className="list-disc pl-3 space-y-0.5">{items.map((item, i) => <li key={i}>{item}</li>)}</ul>
    </div>
  );
}

// A check-in from the MortalLoom phone app is the user's own: progress, note, blockers and commitments, without a status.
export default function GoalCheckIns({
  goal, checkInsOpen, setCheckInsOpen, checkingIn, handleCheckIn
}) {
  const latest = goal.checkIns?.at(-1);
  const latestStatus = CHECK_IN_STATUS_CONFIG[latest?.status]?.label;

  return (
    <div>
      <div className="flex items-center justify-between mb-2">
        <button
          type="button"
          aria-expanded={checkInsOpen}
          onClick={() => setCheckInsOpen(!checkInsOpen)}
          className="flex items-center gap-1 text-xs font-medium text-gray-400 hover:text-white"
        >
          {checkInsOpen ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />}
          <ClipboardCheck className="w-3.5 h-3.5" />
          <span>Check-ins ({goal.checkIns?.length || 0})</span>
          {latestStatus && (
            <>
              <span aria-hidden="true" className={`ml-1 w-2 h-2 rounded-full ${CHECK_IN_DOT_COLORS[latest.status]}`} />
              <span className="sr-only">Latest status: {latestStatus}</span>
            </>
          )}
        </button>
        {goal.status === 'active' && (
          <button
            onClick={handleCheckIn}
            disabled={checkingIn}
            className="port-studio-btn port-btn-tint flex items-center gap-1 px-2 py-1 text-[10px] pointer-coarse:min-h-11 rounded disabled:opacity-50"
          >
            <Wand2 className={`w-3 h-3 ${checkingIn ? 'animate-spin' : ''}`} />
            {checkingIn ? 'Checking in...' : 'Run Check-In'}
          </button>
        )}
        {goal.status === 'active' && <DefaultModelRunsOn />}
      </div>
      {checkInsOpen && goal.checkIns?.length > 0 && (
        <div className="space-y-2 max-h-48 overflow-y-auto">
          {[...goal.checkIns].reverse().map(ci => {
            const sc = CHECK_IN_STATUS_CONFIG[ci.status];
            // The phone saves 0% with the alignment rating of a lifelong goal, which has no progress.
            const progress = ci.actualProgress ?? (ci.alignmentRating == null ? ci.progressPct : ci.progressPct || null);
            const facts = [
              progress != null && `Progress: ${Math.round(progress)}%${ci.expectedProgress != null ? ` / ${ci.expectedProgress}% expected` : ''}`,
              ci.attendanceRate != null && `${ci.attendanceRate}% activity`,
              ci.alignmentRating != null && `Alignment: ${ci.alignmentRating}/10`,
            ].filter(Boolean);
            return (
              <div key={ci.id} className="p-2 rounded bg-port-bg border border-port-border space-y-1">
                <div className="flex items-center justify-between">
                  <span className="text-[10px] text-gray-500">{formatDateNumeric(ci.date)}</span>
                  {sc && <Pill tone="bare" size="xs" bordered={false} className={`${sc.bg} ${sc.color}`}>{sc.label}</Pill>}
                </div>
                {facts.length > 0 && <div className="text-[10px] text-gray-500">{facts.join(' · ')}</div>}
                {ci.promptAnswered && <p className="text-[10px] text-gray-500">{ci.promptAnswered}</p>}
                {ci.note && <p className="text-xs text-gray-300 whitespace-pre-line break-words">{ci.note}</p>}
                <CheckInList label="Blockers" items={ci.blockers} />
                <CheckInList label="Commitments" items={ci.commitments} />
                {ci.assessment && <p className="text-xs text-gray-300">{ci.assessment}</p>}
                {ci.recommendations?.length > 0 && (
                  <ul className="text-[10px] text-gray-400 list-disc pl-3 space-y-0.5">
                    {ci.recommendations.map((r, i) => <li key={i}>{r}</li>)}
                  </ul>
                )}
                {ci.encouragement && (
                  <p className="text-[10px] text-port-accent italic">{ci.encouragement}</p>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
