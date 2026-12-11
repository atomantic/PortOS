import { HeartPulse, Beer } from '../icons';
import SubstanceHealthCorrelation from './SubstanceHealthCorrelation';

const ICONS = (
  <>
    <HeartPulse size={16} className="text-port-success" />
    <Beer size={16} className="text-port-warning" />
  </>
);

const SUBSTANCE = { field: 'alcoholGrams', name: 'Alcohol', axisLabel: 'Alcohol (g)', unit: 'g', fill: 'warning' };
const METRICS = [{ key: 'hrv', name: 'HRV', unit: ' ms', stroke: 'success' }];

function summarize(dailyData) {
  const drinkingDays = dailyData.filter(d => d.alcoholGrams != null && d.alcoholGrams > 0 && d.hrv != null);
  const soberDays = dailyData.filter(d => (d.alcoholGrams == null || d.alcoholGrams === 0) && d.hrv != null);

  if (drinkingDays.length === 0) return 'No alcohol data recorded in this period.';
  if (soberDays.length === 0) return 'No sober days recorded in this period.';

  const avgHrvDrinking = Math.round(drinkingDays.reduce((sum, d) => sum + d.hrv, 0) / drinkingDays.length);
  const avgHrvSober = Math.round(soberDays.reduce((sum, d) => sum + d.hrv, 0) / soberDays.length);
  const percentDiff = avgHrvSober > 0
    ? Math.abs(((avgHrvSober - avgHrvDrinking) / avgHrvSober) * 100).toFixed(0)
    : '0';

  return `HRV averages ${avgHrvDrinking}ms on drinking days vs ${avgHrvSober}ms on sober days (${percentDiff}% difference)`;
}

export default function AlcoholHrvCorrelation({ data, range }) {
  return (
    <SubstanceHealthCorrelation
      data={data}
      range={range}
      title="Alcohol vs HRV"
      icons={ICONS}
      chartTitle="Alcohol versus heart rate variability"
      chartDesc="Combined chart comparing daily alcohol consumption with heart rate variability over time."
      substance={SUBSTANCE}
      metrics={METRICS}
      metricAxisLabel="HRV (ms)"
      summarize={summarize}
    />
  );
}
