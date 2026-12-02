import ProgressBar from '../../../ui/ProgressBar.jsx';
import { Zap, ChevronDown, ChevronRight } from '../../../icons';
import { pluralize } from '../../../../lib/textUtils';
import { getSuccessRateColor, getSuccessRateTone } from './learningPresentation';

export default function LearningModelsSection({ models, expanded, onToggle }) {
  if (!models?.length) return null;

  return (
    <div>
      <button
        type="button"
        aria-expanded={expanded}
        onClick={onToggle}
        className="flex items-center gap-2 w-full text-left mb-3"
      >
        {expanded ? <ChevronDown size={16} /> : <ChevronRight size={16} />}
        <Zap size={16} className="text-yellow-400" />
        <span className="font-medium text-white">Model Performance</span>
        <span className="text-xs text-gray-500">
          ({models.length} tiers)
        </span>
      </button>
      {expanded && (
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
          {models.map((model, idx) => {
            const tierLabels = {
              'light': { label: 'Haiku', desc: 'Fast, simple tasks' },
              'medium': { label: 'Sonnet', desc: 'Balanced performance' },
              'heavy': { label: 'Opus', desc: 'Complex tasks' },
              'user-specified': { label: 'User Selected', desc: 'Manual override' }
            };
            const info = tierLabels[model.tier] || { label: model.tier, desc: '' };

            return (
              <div key={idx} className="bg-port-card border border-port-border rounded-lg p-4">
                <div className="flex items-center justify-between mb-2">
                  <span className="text-sm font-medium text-white">{info.label}</span>
                  <span className={`text-lg font-bold ${getSuccessRateColor(model.successRate)}`}>
                    {model.successRate}%
                  </span>
                </div>
                <ProgressBar
                  percent={model.successRate}
                  label={`${info.label} success rate`}
                  role="meter"
                  valueText={`${model.successRate}%`}
                  tone={getSuccessRateTone(model.successRate)}
                  track="border"
                  size="md"
                  className="mb-2"
                />
                <div className="flex justify-between text-xs text-gray-500">
                  <span>{info.desc}</span>
                  <span>{pluralize(model.completed, 'task')} • {model.avgDurationMin}m avg</span>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
