import { getDailyNicotine } from '../../services/apiMeatspace.js';
import DailySubstanceChart from './DailySubstanceChart';

const entryValue = (entry) => entry.nicotine?.totalMg;
const toPoint = (mg) => ({ mg });

const CustomTooltip = ({ active, payload, label }) => {
  if (!active || !payload?.length) return null;
  const mg = payload[0].payload.mg;
  return (
    <div className="bg-port-card border border-port-border rounded-lg p-2 text-sm">
      <p className="text-gray-400">{label}</p>
      <p className={`font-semibold ${mg > 20 ? 'text-port-warning' : 'text-white'}`}>
        {mg} mg
      </p>
    </div>
  );
};

const TOOLTIP = <CustomTooltip />;

export default function NicotineChart({ onRefreshKey, onViewChange }) {
  return (
    <DailySubstanceChart
      fetchDaily={getDailyNicotine}
      entryValue={entryValue}
      toPoint={toPoint}
      dataKey="mg"
      rangeAriaLabel="Nicotine chart date range"
      loadFailureMessage="Could not load daily nicotine. The chart is hidden so a failed load is not shown as zero."
      chartTitle="Daily nicotine intake"
      chartDesc="Bar chart of nicotine intake per day over the selected period."
      yAxisLabel="mg"
      barColor="axis"
      tooltip={TOOLTIP}
      onRefreshKey={onRefreshKey}
      onViewChange={onViewChange}
    />
  );
}
