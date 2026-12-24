import { useState, useEffect, useCallback, useId, useRef } from 'react';
import { ClipboardList, Save } from '../../icons';
import toast from '../../ui/Toast';
import { getMeatspaceConfig, updateMeatspaceConfig } from '../../../services/apiMeatspace.js';
import BrailleSpinner from '../../BrailleSpinner';
import LoadFailureNotice from '../LoadFailureNotice';
import { useStickyTopOffset } from '../../../hooks/useStickyTopOffset';

const SMOKING_OPTIONS = [
  { value: 'never', label: 'Never' },
  { value: 'former', label: 'Former' },
  { value: 'current', label: 'Current' }
];

const SEX_OPTIONS = [
  { value: 'male', label: 'Male' },
  { value: 'female', label: 'Female' },
  { value: null, label: 'Unknown' }
];

const DIET_OPTIONS = [
  { value: 'excellent', label: 'Excellent' },
  { value: 'good', label: 'Good' },
  { value: 'fair', label: 'Fair' },
  { value: 'poor', label: 'Poor' }
];

const STRESS_OPTIONS = [
  { value: 'low', label: 'Low' },
  { value: 'moderate', label: 'Moderate' },
  { value: 'high', label: 'High' }
];

const SEX_SOURCE_LABELS = {
  genome: 'auto-detected from genome',
  questionnaire: 'set by you',
  mortalloom: 'synced from MortalLoom'
};

// An absent answer and a cleared one (null) are the same saved state.
const sameAnswers = (a, b) => Object.keys({ ...a, ...b }).every(key => (a?.[key] ?? null) === (b?.[key] ?? null));

export default function LifestyleTab() {
  const [config, setConfig] = useState(null);
  const [lifestyle, setLifestyle] = useState(null);
  const [sex, setSex] = useState(null);
  const [saved, setSaved] = useState(null);
  const [saving, setSaving] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadFailed, setLoadFailed] = useState(false);
  const loadSeq = useRef(0);
  const isDirty = saved != null && (sex !== saved.sex || !sameAnswers(lifestyle, saved.lifestyle));
  const stickyBarRef = useStickyTopOffset(isDirty);

  const fetchData = useCallback(async () => {
    const seq = ++loadSeq.current;
    const data = await getMeatspaceConfig({ silent: true }).catch(() => null);
    if (seq !== loadSeq.current) return;
    // A form seeded with defaults after a failed read would show them as the stored
    // profile, and an edit would be compared with them.
    if (!data) {
      setLoadFailed(true);
      setLoading(false);
      return;
    }
    setLoadFailed(false);
    setConfig(data);
    setSex(data.sex ?? null);
    const loaded = data.lifestyle || {
      smokingStatus: 'never',
      exerciseMinutesPerWeek: 150,
      sleepHoursPerNight: 7.5,
      dietQuality: 'good',
      stressLevel: 'moderate',
      bmi: null,
      chronicConditions: []
    };
    setLifestyle(loaded);
    setSaved({ sex: data.sex ?? null, lifestyle: loaded });
    setLoading(false);
  }, []);

  useEffect(() => {
    fetchData();
  }, [fetchData]);

  const handleSave = async () => {
    setSaving(true);
    // Send only what was edited here, so a tab opened earlier cannot undo a newer
    // answer. `sexSource` follows a manual choice, so genome detection keeps it.
    const answers = Object.fromEntries(Object.entries(lifestyle)
      .filter(([key, value]) => (value ?? null) !== (saved.lifestyle[key] ?? null)));
    const payload = {
      ...(sex === saved.sex ? {} : { sex, sexSource: sex ? 'questionnaire' : null }),
      ...(Object.keys(answers).length ? { lifestyle: answers } : {})
    };
    const result = await updateMeatspaceConfig(payload).catch(() => null);
    setSaving(false);
    if (result) {
      setConfig(result);
      // Take over answers changed elsewhere; edits made during the save stay and stay dirty.
      const stored = { ...lifestyle, ...result.lifestyle };
      setLifestyle(prev => ({
        ...stored,
        ...Object.fromEntries(Object.entries(prev).filter(([key, value]) => value !== lifestyle[key]))
      }));
      setSaved({ sex, lifestyle: stored });
      toast.success('Lifestyle updated — death clock recalculated');
    }
  };

  const updateField = (field, value) => {
    setLifestyle(prev => ({ ...prev, [field]: value }));
  };

  if (loading) {
    return (
      <div className="flex justify-center py-12">
        <BrailleSpinner text="Loading lifestyle data" />
      </div>
    );
  }

  if (loadFailed) {
    return <LoadFailureNotice message="Could not load your lifestyle profile." onRetry={fetchData} />;
  }

  return (
    <div className="space-y-6">
      <div ref={stickyBarRef} className={`flex items-center justify-end gap-3 ${isDirty ? 'sticky top-0 z-10 bg-port-bg py-2' : ''}`}>
        <span role="status" className="text-sm text-port-warning">{isDirty ? 'Unsaved changes' : ''}</span>
        <button
          type="button"
          onClick={handleSave}
          disabled={saving}
          className="port-btn port-btn-primary flex gap-1.5 pointer-coarse:min-h-11"
        >
          <Save size={14} />
          {saving ? 'Saving...' : 'Save'}
        </button>
      </div>

      {/* Sex */}
      <div className="bg-port-card border border-port-border rounded-xl p-6">
        <div className="flex items-center gap-2 mb-4">
          <ClipboardList size={18} className="text-port-accent" />
          <h2 className="text-sm font-medium text-gray-400 uppercase tracking-wider">Profile</h2>
        </div>
        <div>
          <div className="flex items-center justify-between mb-2">
            <span className="block text-xs text-gray-500 uppercase">Biological Sex</span>
            {SEX_SOURCE_LABELS[config?.sexSource] && (
              <span className="text-[10px] text-gray-600 italic">
                {SEX_SOURCE_LABELS[config.sexSource]}
              </span>
            )}
          </div>
          <div className="flex flex-wrap gap-2" role="group" aria-label="Biological Sex">
            {SEX_OPTIONS.map(opt => (
              <button
                key={opt.label}
                type="button"
                aria-pressed={sex === opt.value}
                onClick={() => setSex(opt.value)}
                className={`px-3 py-1.5 text-sm rounded-lg border pointer-coarse:min-h-11 pointer-coarse:min-w-11 ${
                  sex === opt.value
                    ? 'border-port-accent bg-port-accent/20 text-port-accent'
                    : 'border-port-border text-gray-400 hover:border-gray-500'
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>
          <p className="text-xs text-gray-600 mt-2">
            Used for SSA-baseline life expectancy, alcohol-risk thresholds, and sex-specific genome markers.
          </p>
        </div>
      </div>

      {/* Lifestyle Questionnaire */}
      <div className="bg-port-card border border-port-border rounded-xl p-6">
        <h2 className="text-sm font-medium text-gray-400 uppercase tracking-wider mb-6">Lifestyle Questionnaire</h2>

        <div className="space-y-5">
          {/* Smoking */}
          <FieldGroup label="Smoking Status">
            <div className="flex flex-wrap gap-2">
              {SMOKING_OPTIONS.map(opt => (
                <button
                  key={opt.value}
                  type="button"
                  aria-pressed={lifestyle?.smokingStatus === opt.value}
                  onClick={() => updateField('smokingStatus', opt.value)}
                  className={`px-3 py-1.5 text-sm rounded-lg border pointer-coarse:min-h-11 pointer-coarse:min-w-11 ${
                    lifestyle?.smokingStatus === opt.value
                      ? 'border-port-accent bg-port-accent/20 text-port-accent'
                      : 'border-port-border text-gray-400 hover:border-gray-500'
                  }`}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </FieldGroup>

          {/* Exercise */}
          <FieldGroup label="Exercise (minutes/week)" htmlFor="lifestyle-exercise-minutes">
            <div className="flex items-center gap-3">
              <input
                id="lifestyle-exercise-minutes"
                type="range"
                min="0"
                max="600"
                step="15"
                value={lifestyle?.exerciseMinutesPerWeek ?? 150}
                onChange={e => updateField('exerciseMinutesPerWeek', parseInt(e.target.value, 10))}
                className="flex-1 accent-port-accent"
              />
              <span className="text-lg font-mono text-gray-300 w-16 text-right">
                {lifestyle?.exerciseMinutesPerWeek ?? 150}
              </span>
            </div>
            <p className="text-xs text-gray-600 mt-1">
              WHO recommends 150+ min/week moderate or 75+ min/week vigorous activity
            </p>
          </FieldGroup>

          {/* Sleep */}
          <FieldGroup label="Sleep (hours/night)" htmlFor="lifestyle-sleep-hours">
            <div className="flex items-center gap-3">
              <input
                id="lifestyle-sleep-hours"
                type="range"
                min="3"
                max="12"
                step="0.5"
                value={lifestyle?.sleepHoursPerNight ?? 7.5}
                onChange={e => updateField('sleepHoursPerNight', parseFloat(e.target.value))}
                className="flex-1 accent-port-accent"
              />
              <span className="text-lg font-mono text-gray-300 w-12 text-right">
                {lifestyle?.sleepHoursPerNight ?? 7.5}
              </span>
            </div>
            <p className="text-xs text-gray-600 mt-1">
              Optimal range: 7-9 hours for longevity
            </p>
          </FieldGroup>

          {/* Diet Quality */}
          <FieldGroup label="Diet Quality">
            <div className="flex flex-wrap gap-2">
              {DIET_OPTIONS.map(opt => (
                <button
                  key={opt.value}
                  type="button"
                  aria-pressed={lifestyle?.dietQuality === opt.value}
                  onClick={() => updateField('dietQuality', opt.value)}
                  className={`px-3 py-1.5 text-sm rounded-lg border pointer-coarse:min-h-11 pointer-coarse:min-w-11 ${
                    lifestyle?.dietQuality === opt.value
                      ? 'border-port-accent bg-port-accent/20 text-port-accent'
                      : 'border-port-border text-gray-400 hover:border-gray-500'
                  }`}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </FieldGroup>

          {/* Stress Level */}
          <FieldGroup label="Stress Level">
            <div className="flex flex-wrap gap-2">
              {STRESS_OPTIONS.map(opt => (
                <button
                  key={opt.value}
                  type="button"
                  aria-pressed={lifestyle?.stressLevel === opt.value}
                  onClick={() => updateField('stressLevel', opt.value)}
                  className={`px-3 py-1.5 text-sm rounded-lg border pointer-coarse:min-h-11 pointer-coarse:min-w-11 ${
                    lifestyle?.stressLevel === opt.value
                      ? 'border-port-accent bg-port-accent/20 text-port-accent'
                      : 'border-port-border text-gray-400 hover:border-gray-500'
                  }`}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </FieldGroup>

          {/* BMI */}
          <FieldGroup label="BMI (auto-calculated from body data when available)" htmlFor="lifestyle-bmi">
            <div className="flex items-center gap-3">
              <input
                id="lifestyle-bmi"
                type="number"
                min="10"
                max="80"
                step="0.1"
                value={lifestyle?.bmi ?? ''}
                onChange={e => updateField('bmi', e.target.value ? parseFloat(e.target.value) : null)}
                placeholder="e.g. 22.5"
                className="w-32 px-3 py-1.5 text-sm font-mono bg-port-bg border border-port-border rounded-lg text-gray-300 placeholder:text-gray-600"
              />
              {lifestyle?.bmi != null && (
                <span className={`text-sm font-medium ${
                  lifestyle.bmi >= 18.5 && lifestyle.bmi < 25 ? 'text-port-success' :
                  lifestyle.bmi >= 25 && lifestyle.bmi < 30 ? 'text-port-warning' :
                  'text-port-error'
                }`}>
                  {lifestyle.bmi < 18.5 ? 'Underweight' :
                   lifestyle.bmi < 25 ? 'Normal' :
                   lifestyle.bmi < 30 ? 'Overweight' : 'Obese'}
                </span>
              )}
            </div>
          </FieldGroup>
        </div>
      </div>

      {/* Impact Preview */}
      <div className="bg-port-card border border-port-border rounded-xl p-6">
        <h2 className="text-sm font-medium text-gray-400 uppercase tracking-wider mb-3">Impact on Life Expectancy</h2>
        <p className="text-xs text-gray-600 mb-3">
          Changes to lifestyle factors are immediately reflected in your death clock calculation when you save.
        </p>
        <div className="grid grid-cols-2 md:grid-cols-4 gap-2 text-sm">
          <ImpactItem
            label="Smoking"
            value={lifestyle?.smokingStatus}
            impact={lifestyle?.smokingStatus === 'never' ? '+0' :
                    lifestyle?.smokingStatus === 'former' ? '-2' : '-10'}
          />
          <ImpactItem
            label="Exercise"
            value={`${lifestyle?.exerciseMinutesPerWeek ?? 150} min`}
            impact={(lifestyle?.exerciseMinutesPerWeek ?? 150) > 150 ? '+2' :
                    (lifestyle?.exerciseMinutesPerWeek ?? 150) >= 75 ? '+0.5' : '-2'}
          />
          <ImpactItem
            label="Sleep"
            value={`${lifestyle?.sleepHoursPerNight ?? 7.5}h`}
            impact={(lifestyle?.sleepHoursPerNight ?? 7.5) >= 7 && (lifestyle?.sleepHoursPerNight ?? 7.5) <= 9 ? '+1' :
                    (lifestyle?.sleepHoursPerNight ?? 7.5) >= 6 ? '+0' : '-1.5'}
          />
          <ImpactItem
            label="Diet"
            value={lifestyle?.dietQuality}
            impact={lifestyle?.dietQuality === 'excellent' ? '+2' :
                    lifestyle?.dietQuality === 'good' ? '+0.5' :
                    lifestyle?.dietQuality === 'fair' ? '+0' : '-3'}
          />
        </div>
      </div>
    </div>
  );
}

// `htmlFor` names a single control; without it the group holds a button set
// with no labelable control, so the text becomes the group's accessible name
// instead of an orphan <label> pointing at nothing.
function FieldGroup({ label, htmlFor, children }) {
  const labelId = useId();
  if (!htmlFor) {
    return (
      <div role="group" aria-labelledby={labelId}>
        <span id={labelId} className="block text-xs text-gray-500 uppercase mb-2">{label}</span>
        {children}
      </div>
    );
  }
  return (
    <div>
      <label htmlFor={htmlFor} className="block text-xs text-gray-500 uppercase mb-2">{label}</label>
      {children}
    </div>
  );
}

function ImpactItem({ label, value, impact }) {
  const isPositive = impact.startsWith('+') && impact !== '+0';
  const isNegative = impact.startsWith('-');
  return (
    <div className="bg-port-bg/50 rounded-lg px-3 py-2">
      <p className="text-xs text-gray-500">{label}</p>
      <p className="text-gray-400 capitalize">{value}</p>
      <p className={`font-mono font-medium ${
        isPositive ? 'text-port-success' : isNegative ? 'text-port-error' : 'text-gray-500'
      }`}>
        {impact} yrs
      </p>
    </div>
  );
}
