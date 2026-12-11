import { ReferenceLine } from '../ui/charts';
import { getDailyAlcohol } from '../../services/apiMeatspace.js';
import DailySubstanceChart from './DailySubstanceChart';
import { GRAM_THRESHOLDS, drinkThresholds, drinksToGrams } from '../../../../server/lib/alcoholUnits.js';

const UNITS = [
  { id: 'grams', label: 'Grams' },
  { id: 'drinks', label: 'Drinks' }
];

const entryValue = (entry) => entry.alcohol?.standardDrinks;
const toPoint = (drinks) => ({ drinks, grams: drinksToGrams(drinks) });
const dataKeyForUnit = (unit) => unit === 'grams' ? 'grams' : 'drinks';

const CustomTooltip = ({ active, payload, label, dailyMax }) => {
  if (!active || !payload?.length) return null;
  const { drinks, grams } = payload[0].payload;
  return (
    <div className="bg-port-card border border-port-border rounded-lg p-2 text-sm">
      <p className="text-gray-400">{label}</p>
      <p className={`font-semibold ${grams > GRAM_THRESHOLDS.dailyDanger ? 'text-port-error' : grams > GRAM_THRESHOLDS.dailyTarget ? 'text-port-warning' : 'text-port-success'}`}>
        {grams}g
      </p>
      <p className={`text-xs ${drinks > dailyMax ? 'text-port-error' : 'text-gray-400'}`}>
        {drinks} std drinks
      </p>
    </div>
  );
};

export default function AlcoholChart({ sex = 'male', onRefreshKey, onViewChange }) {
  const { dailyMax } = drinkThresholds(sex);

  const referenceLines = (unit, chartColors) => unit === 'grams' ? (
    <>
      <ReferenceLine
        y={GRAM_THRESHOLDS.dailyTarget}
        stroke={chartColors.success}
        strokeDasharray="5 5"
        label={{ value: `${GRAM_THRESHOLDS.dailyTarget}g target`, fill: chartColors.success, fontSize: 10, position: 'right' }}
      />
      <ReferenceLine
        y={GRAM_THRESHOLDS.dailyDanger}
        stroke={chartColors.error}
        strokeDasharray="5 5"
        label={{ value: `${GRAM_THRESHOLDS.dailyDanger}g danger`, fill: chartColors.error, fontSize: 10, position: 'right' }}
      />
    </>
  ) : (
    <ReferenceLine
      y={dailyMax}
      stroke={chartColors.warning}
      strokeDasharray="5 5"
      label={{ value: 'Daily limit', fill: chartColors.warning, fontSize: 10, position: 'right' }}
    />
  );

  return (
    <DailySubstanceChart
      fetchDaily={getDailyAlcohol}
      entryValue={entryValue}
      toPoint={toPoint}
      dataKey={dataKeyForUnit}
      units={UNITS}
      defaultUnit="grams"
      unitAriaLabel="Alcohol chart units"
      rangeAriaLabel="Alcohol chart date range"
      loadFailureMessage="Could not load daily alcohol. The chart is hidden so a failed load is not shown as zero drinks."
      chartTitle="Daily alcohol consumption"
      chartDesc="Bar chart of standard drinks per day over the selected period."
      tooltip={<CustomTooltip dailyMax={dailyMax} />}
      referenceLines={referenceLines}
      onRefreshKey={onRefreshKey}
      onViewChange={onViewChange}
    />
  );
}
