import ProgressBar from '../../ui/ProgressBar.jsx';
import { useNavigate } from '../../../lib/router/index.js';
import { Beer, Scale, HeartPulse, Dna, Eye, Dumbbell, Database, Rocket, Calendar } from '../../icons';
import { getLatestHealthMetrics } from '../../../services/apiHealth.js';
import {
  getMeatspaceOverview,
  getAlcoholSummary,
  getBodyHistory,
  getBloodTests,
  getEpigeneticTests,
  getEyeExams,
  getLifeCalendar,
} from '../../../services/apiMeatspace.js';
import BrailleSpinner from '../../BrailleSpinner';
import DeathClockCountdown from '../../DeathClockCountdown';
import ProvenanceChip from '../../ui/ProvenanceChip';
import { useSocketResource } from '../../../hooks/useSocketResource';
import { clickableProps, onActivateKeyDown } from '../../../lib/a11yKeyboard.js';
import { formatWeight, formatPercent, formatDateShort, formatCount } from '../../../lib/formatters';
import LoadFailureNotice from '../LoadFailureNotice';

function HealthTile({ icon: Icon, iconColor, label, metrics, onClick }) {
  return (
    <div
      onClick={onClick}
      {...(onClick ? clickableProps(onClick) : {})}
      onKeyDown={onClick ? onActivateKeyDown(onClick) : undefined}
      className={`bg-port-card border border-port-border rounded-lg p-3 ${
        onClick ? 'cursor-pointer hover:border-port-accent/50 transition-colors' : ''
      }`}
    >
      <div className="flex items-center gap-2 mb-2">
        <Icon size={14} className={iconColor} />
        <span className="text-xs font-medium text-gray-400 uppercase tracking-wider">{label}</span>
      </div>
      <div className="space-y-1">
        {metrics.map((m, i) => (
          <div key={i} className="flex justify-between items-center">
            <span className="text-xs text-gray-500">{m.label}</span>
            <span className={`text-xs font-medium ${m.color || 'text-gray-300'}`}>{m.value}</span>
          </div>
        ))}
      </div>
    </div>
  );
}

function BirthDatePrompt({ tone = 'text-gray-500', ...props }) {
  const navigate = useNavigate();
  return (
    <div className="flex flex-wrap items-center gap-3" {...props}>
      <p className={`text-sm ${tone}`}>Death clock unavailable — birth date not set.</p>
      <button
        type="button"
        onClick={() => navigate('/meatspace/age')}
        className="border border-port-accent/40 rounded-lg px-3 py-1.5 text-sm text-port-accent hover:bg-port-accent/10 pointer-coarse:min-h-11"
      >
        Set birth date
      </button>
    </div>
  );
}

function CompactCountdown({ deathDate, lifeExpectancy, percentComplete, lev }) {
  if (!deathDate) {
    return <BirthDatePrompt />;
  }

  return (
    <div>
      <div className="flex items-baseline gap-2 mb-2">
        <h2 className="text-xs font-medium text-gray-400 uppercase tracking-wider">Time Remaining</h2>
        <ProvenanceChip
          level="inferred"
          explainer="Estimated from an actuarial baseline, then adjusted by your genome and lifestyle data — a model, not a fixed date."
          whatWouldChange="New genome, lifestyle, or body-metric data shifts the projection; the actuarial baseline updates with your age."
        />
        <span className="text-xs text-gray-500">
          ({formatDateShort(deathDate)})
          {lev?.onTrack && <span className="text-port-success font-medium"> +LEV</span>}
        </span>
      </div>
      <DeathClockCountdown deathDate={deathDate} size="md" className="mb-3" />

      {lifeExpectancy && (
        <p className="text-xs text-gray-400 mb-3">
          SSA: <span className="text-gray-300">{lifeExpectancy.baseline}y</span>
          {' · '}Genome: <span className="text-gray-300">{lifeExpectancy.genomeAdjusted}y</span>
          {' · '}Lifestyle: <span className={lifeExpectancy.lifestyleAdjustment >= 0 ? 'text-port-success' : 'text-port-error'}>
            {lifeExpectancy.lifestyleAdjustment >= 0 ? '+' : ''}{lifeExpectancy.lifestyleAdjustment}y
          </span>
          {' · '}Total: <span className="text-white font-medium">{lifeExpectancy.total}y</span>
        </p>
      )}

      {percentComplete != null && (
        <div>
          <div className="flex justify-between text-xs text-gray-500 mb-1">
            <span>Life progress</span>
            <span>{percentComplete}%</span>
          </div>
          <ProgressBar
            percent={percentComplete}
            label="Life progress"
            valueText={`${percentComplete}%`}
            tone={percentComplete > 80 ? 'error' : percentComplete > 60 ? 'warning' : 'accent'}
            track="border"
            duration={1000}
          />
        </div>
      )}
    </div>
  );
}

function CompactLEV({ lev }) {
  const { ageAtLEV, yearsToLEV, onTrack, adjustedLifeExpectancy } = lev;
  const margin = Math.round((adjustedLifeExpectancy - ageAtLEV) * 10) / 10;

  return (
    <div>
      <div className="flex items-center gap-2 mb-3">
        <Rocket size={14} className="text-port-accent" />
        <h2 className="text-xs font-medium text-gray-400 uppercase tracking-wider">LEV Tracker</h2>
        <ProvenanceChip
          level="speculative"
          explainer="Longevity Escape Velocity assumes medical progress outpaces aging by ~2045 — a forward-looking bet on the future, not a measurement."
          whatWouldChange="The pace of longevity research and your adjusted life expectancy moving the on-track/at-risk margin."
        />
      </div>

      <div className="mb-3">
        <span className={`inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-xs font-medium ${
          onTrack ? 'bg-port-success/10 text-port-success' : 'bg-port-error/10 text-port-error'
        }`}>
          <span className={`w-1.5 h-1.5 rounded-full ${onTrack ? 'bg-port-success' : 'bg-port-error'}`} />
          {onTrack ? 'On Track' : 'At Risk'}
        </span>
      </div>

      <div className="space-y-1.5">
        <div className="flex justify-between">
          <span className="text-xs text-gray-500">Years to LEV</span>
          <span className="text-sm font-bold text-white">{yearsToLEV}</span>
        </div>
        <div className="flex justify-between">
          <span className="text-xs text-gray-500">Age at LEV</span>
          <span className="text-sm font-bold text-white">{ageAtLEV}</span>
        </div>
        <div className="flex justify-between">
          <span className="text-xs text-gray-500">Margin</span>
          <span className={`text-sm font-bold ${onTrack ? 'text-port-success' : 'text-port-error'}`}>
            {onTrack ? '+' : ''}{margin}y
          </span>
        </div>
        <div className="flex justify-between">
          <span className="text-xs text-gray-500">Adjusted LE</span>
          <span className="text-sm font-bold text-white">{adjustedLifeExpectancy}y</span>
        </div>
      </div>
    </div>
  );
}

function riskColor(level) {
  if (level === 'low') return 'text-port-success';
  if (level === 'moderate') return 'text-port-warning';
  return 'text-port-error';
}

const OVERVIEW_EVENTS = ['meatspace:changed', 'meatspace:death-clock:changed'];
const fetchHealthBody = () => getLatestHealthMetrics(['body_mass', 'body_fat_percentage', 'lean_body_mass']);
function useOverviewResource(resource, fetchResource) {
  return useSocketResource(fetchResource, {
    events: OVERVIEW_EVENTS,
    matchesEvent: (payload, event) => event === 'meatspace:death-clock:changed'
      ? resource === 'overview' || resource === 'calendar'
      : payload?.resources?.includes(resource),
  });
}

export default function OverviewTab() {
  const { data, loading, refetch: refetchOverview } = useOverviewResource('overview', getMeatspaceOverview);
  const { data: alcohol } = useOverviewResource('alcohol', getAlcoholSummary);
  const { data: body } = useOverviewResource('body', getBodyHistory);
  const { data: healthBody } = useOverviewResource('healthBody', fetchHealthBody);
  const { data: blood } = useOverviewResource('blood', getBloodTests);
  const { data: epigenetic } = useOverviewResource('epigenetic', getEpigeneticTests);
  const { data: eyes } = useOverviewResource('eyes', getEyeExams);
  const { data: calendar } = useOverviewResource('calendar', getLifeCalendar);
  const navigate = useNavigate();

  if (loading) {
    return (
      <div className="flex items-center justify-center h-64">
        <BrailleSpinner text="Loading" />
      </div>
    );
  }

  if (!data) {
    return <LoadFailureNotice message="Could not load overview data. Retry." onRetry={refetchOverview} />;
  }

  const { deathClock, lev, summary } = data;
  const manualBody = Array.isArray(body) ? body.findLast(b => b.weightLbs) ?? null : null;
  // Use Apple Health body data if it's more recent than manual entries
  const hWeight = healthBody?.body_mass;
  const hFat = healthBody?.body_fat_percentage;
  const hLean = healthBody?.lean_body_mass;
  const useHealth = hWeight?.date && (!manualBody?.date || hWeight.date > manualBody.date);
  const latestBody = useHealth
    // Rounding is the display layer's job (formatWeight/formatPercent below);
    // only the fraction → percent conversion happens here.
    ? { weightLbs: hWeight.value, fatPct: hFat ? hFat.value * 100 : null, leanLbs: hLean ? hLean.value : null }
    : manualBody;
  const latestBlood = blood?.tests?.[blood.tests.length - 1] ?? null;
  const latestEpigenetic = epigenetic?.tests?.[epigenetic.tests.length - 1] ?? null;
  const latestEye = eyes?.exams?.[eyes.exams.length - 1] ?? null;

  return (
    <div className="space-y-4">
      {/* Row 1 — Hero: Death Clock + LEV */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
        <div className={`${lev ? 'lg:col-span-2' : 'lg:col-span-3'} bg-port-card border border-port-border rounded-xl p-4`}>
          {deathClock?.error ? (
            <BirthDatePrompt role="alert" tone="text-port-warning" />
          ) : (
            <CompactCountdown
              deathDate={deathClock?.deathDate}
              lifeExpectancy={deathClock?.lifeExpectancy}
              percentComplete={deathClock?.percentComplete}
              lev={lev}
            />
          )}
        </div>
        {lev && (
          <div className="bg-port-card border border-port-border rounded-xl p-4">
            <CompactLEV lev={lev} />
          </div>
        )}
      </div>

      {/* Row 2 — Vitals */}
      {deathClock && !deathClock.error && (
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
          <div className="bg-port-card border border-port-border rounded-lg p-3">
            <span className="text-xs text-gray-500">Current Age</span>
            <p className="text-xl font-bold text-white">{deathClock.ageYears}y</p>
          </div>
          <div className="bg-port-card border border-port-border rounded-lg p-3">
            <span className="text-xs text-gray-500">Years Remaining</span>
            <p className="text-xl font-bold text-port-warning">{deathClock.yearsRemaining}y</p>
          </div>
          <div className="bg-port-card border border-port-border rounded-lg p-3">
            <span className="text-xs text-gray-500">Healthy Years</span>
            <p className="text-xl font-bold text-port-success">{deathClock.healthyYearsRemaining}y</p>
          </div>
        </div>
      )}

      {/* Row 3 — Health Tiles */}
      <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
        <HealthTile
          icon={Beer}
          iconColor="text-amber-400"
          label="Alcohol"
          onClick={() => navigate('/meatspace/alcohol')}
          metrics={[
            { label: 'Today', value: alcohol ? `${alcohol.grams?.today?.toFixed(1) ?? '0'}g` : '—' },
            { label: '7d avg', value: alcohol ? `${alcohol.grams?.avg7day?.toFixed(1) ?? '0'}g` : '—' },
            { label: 'Risk', value: alcohol?.riskLevel ?? '—', color: alcohol ? riskColor(alcohol.riskLevel) : 'text-gray-500' },
          ]}
        />
        <HealthTile
          icon={Scale}
          iconColor="text-blue-400"
          label="Body"
          onClick={() => navigate('/meatspace/body')}
          metrics={[
            { label: 'Weight', value: formatWeight(latestBody?.weightLbs) },
            { label: 'Body fat', value: formatPercent(latestBody?.fatPct) },
            { label: latestBody?.leanLbs ? 'Lean' : 'Muscle',
              value: latestBody?.leanLbs ? formatWeight(latestBody.leanLbs) : formatPercent(latestBody?.musclePct) },
          ]}
        />
        <HealthTile
          icon={HeartPulse}
          iconColor="text-red-400"
          label="Blood"
          onClick={() => navigate('/meatspace/blood')}
          metrics={[
            { label: 'Tests', value: blood?.tests?.length ?? '—' },
            { label: 'Latest', value: latestBlood?.date ?? '—' },
          ]}
        />
        <HealthTile
          icon={Dna}
          iconColor="text-violet-400"
          label="Epigenetic"
          onClick={() => navigate('/meatspace/age')}
          metrics={[
            { label: 'Bio age', value: latestEpigenetic?.biologicalAge != null ? `${latestEpigenetic.biologicalAge}y` : '—',
              color: latestEpigenetic?.biologicalAge != null && latestEpigenetic?.chronologicalAge != null
                ? (latestEpigenetic.biologicalAge < latestEpigenetic.chronologicalAge ? 'text-port-success' : 'text-port-error')
                : 'text-gray-300' },
            { label: 'Pace', value: latestEpigenetic?.paceOfAging != null ? latestEpigenetic.paceOfAging.toFixed(2) : '—' },
            { label: 'Chrono', value: latestEpigenetic?.chronologicalAge != null ? `${latestEpigenetic.chronologicalAge}y` : '—' },
          ]}
        />
        <HealthTile
          icon={Eye}
          iconColor="text-cyan-400"
          label="Eyes"
          onClick={() => navigate('/meatspace/body')}
          metrics={[
            { label: 'Exams', value: eyes?.exams?.length ?? '—' },
            { label: 'Latest', value: latestEye?.date ?? '—' },
            { label: 'L SPH', value: latestEye?.leftSphere != null ? latestEye.leftSphere.toFixed(2) : '—' },
          ]}
        />
        <HealthTile
          icon={Dumbbell}
          iconColor="text-orange-400"
          label="Lifestyle"
          onClick={() => navigate('/meatspace/lifestyle')}
          metrics={[
            { label: 'Status', value: summary?.hasLifestyleData ? 'Active' : 'Not Set',
              color: summary?.hasLifestyleData ? 'text-port-success' : 'text-gray-500' },
            { label: 'Diet', value: summary?.hasLifestyleData ? 'Set' : '—' },
            { label: 'Exercise', value: summary?.hasLifestyleData ? 'Set' : '—' },
          ]}
        />
        {calendar?.stats && (
          <HealthTile
            icon={Calendar}
            iconColor="text-port-accent"
            label="Life Calendar"
            onClick={() => navigate('/calendar/lifetime')}
            metrics={[
              { label: 'Saturdays left', value: formatCount(calendar.stats.remaining.saturdays) },
              { label: 'Weeks left', value: formatCount(calendar.stats.remaining.weeks) },
              { label: 'Awake days', value: formatCount(calendar.stats.remaining.awakeDays) },
            ]}
          />
        )}
        <HealthTile
          icon={Database}
          iconColor="text-gray-400"
          label="Data"
          metrics={[
            { label: 'Entries', value: summary?.totalEntries ?? '—' },
            { label: 'Last date', value: summary?.lastEntryDate ?? '—' },
            { label: 'Genome', value: summary?.hasGenomeData ? 'Active' : 'Missing',
              color: summary?.hasGenomeData ? 'text-port-success' : 'text-gray-500' },
          ]}
        />
      </div>
    </div>
  );
}
