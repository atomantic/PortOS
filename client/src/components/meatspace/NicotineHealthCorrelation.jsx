import { HeartPulse, Cigarette } from '../icons';
import SubstanceHealthCorrelation from './SubstanceHealthCorrelation';

const ICONS = (
  <>
    <HeartPulse size={16} className="text-port-error" />
    <Cigarette size={16} className="text-gray-400" />
  </>
);

const SUBSTANCE = { field: 'nicotineMg', name: 'Nicotine', axisLabel: 'Nicotine (mg)', unit: ' mg', fill: 'axis' };
const METRICS = [
  { key: 'hr', name: 'Heart Rate', unit: ' bpm', stroke: 'error' },
  // Lighter red than chartColors.error — deliberately distinct from
  // the primary HR line, no matching --port-* token.
  { key: 'restingHr', name: 'Resting HR', unit: ' bpm', stroke: '#f87171', strokeWidth: 1, strokeDasharray: '4 2' }
];

function summarize(dailyData) {
  const nicotineDays = dailyData.filter(d => d.nicotineMg != null && d.nicotineMg > 0 && d.hr != null);
  const cleanDays = dailyData.filter(d => (d.nicotineMg == null || d.nicotineMg === 0) && d.hr != null);

  if (nicotineDays.length === 0) return 'No nicotine data recorded in this period.';
  if (cleanDays.length === 0) return 'No nicotine-free days recorded in this period.';

  const avgHrNicotine = Math.round(nicotineDays.reduce((sum, d) => sum + d.hr, 0) / nicotineDays.length);
  const avgHrClean = Math.round(cleanDays.reduce((sum, d) => sum + d.hr, 0) / cleanDays.length);
  const percentDiff = avgHrClean > 0
    ? Math.abs(((avgHrNicotine - avgHrClean) / avgHrClean) * 100).toFixed(0)
    : '0';

  const direction = avgHrNicotine > avgHrClean ? 'higher' : 'lower';

  return `Avg heart rate is ${avgHrNicotine} bpm on nicotine days vs ${avgHrClean} bpm on clean days (${percentDiff}% ${direction})`;
}

export default function NicotineHealthCorrelation({ data, range }) {
  return (
    <SubstanceHealthCorrelation
      data={data}
      range={range}
      title="Nicotine vs Heart Rate"
      icons={ICONS}
      chartTitle="Nicotine intake versus health metrics"
      chartDesc="Combined chart comparing daily nicotine intake with a health metric over time."
      substance={SUBSTANCE}
      metrics={METRICS}
      metricAxisLabel="HR (bpm)"
      summarize={summarize}
    />
  );
}
