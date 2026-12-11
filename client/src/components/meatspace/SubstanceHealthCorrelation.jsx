import {
  ComposedChart, Line, Bar, XAxis, YAxis, CartesianGrid, Tooltip, Legend, ResponsiveContainer
} from '../ui/charts';
import useChartColors from '../../hooks/useChartColors.js';
import { pluralize } from '../../lib/textUtils';

const MIN_DAYS = 14;

const CustomTooltip = ({ active, payload, label, unitByKey }) => {
  if (!active || !payload?.length) return null;
  return (
    <div className="bg-port-card border border-port-border rounded-lg p-2 text-sm text-white">
      <p className="text-gray-400 mb-1">{label}</p>
      {payload.map((entry) => (
        <p key={entry.dataKey} style={{ color: entry.color ?? entry.fill }} className="my-0.5">
          {entry.name}: {entry.value != null ? Math.round(entry.value * 100) / 100 : '—'}
          {unitByKey[entry.dataKey]}
        </p>
      ))}
    </div>
  );
};

/**
 * Correlation chart of one substance's daily amount (bars, right axis) against health metrics (lines, left axis), shared by the alcohol and nicotine tabs.
 *
 * - `title` / `icons` head the card; `chartTitle` / `chartDesc` label the SVG.
 * - `substance` is `{ field, name, axisLabel, unit, fill }`: `field` is the `dailyData` key, `fill` a `useChartColors` key.
 * - `metrics` is `[{ key, name, unit, stroke, strokeWidth, strokeDasharray }]`, drawn on one shared axis labelled `metricAxisLabel`; `stroke` may be a `useChartColors` key or a literal color.
 * - `summarize(dailyData)` returns the sentence under the chart.
 * Fewer than 14 days of data renders the "need more data" card instead.
 */
export default function SubstanceHealthCorrelation({
  data, range, title, icons, chartTitle, chartDesc, substance, metrics, metricAxisLabel, summarize
}) {
  const chartColors = useChartColors();
  const dailyData = data?.dailyData ?? [];

  if (dailyData.length < MIN_DAYS) {
    return (
      <div className="bg-port-card border border-port-border rounded-xl p-6">
        <div className="flex items-center gap-2 mb-3">
          {icons}
          <h3 className="text-sm font-medium text-gray-400 uppercase tracking-wider">{title}</h3>
        </div>
        <p className="text-gray-400 text-sm">
          Need {MIN_DAYS}+ days of data for correlations — {pluralize(dailyData.length, 'day')} so far.
        </p>
      </div>
    );
  }

  const chartData = dailyData.map(d => {
    const row = { date: d.date?.slice(5) ?? '', substance: d[substance.field] };
    for (const metric of metrics) row[metric.key] = d[metric.key];
    return row;
  });

  const unitByKey = { substance: substance.unit };
  for (const metric of metrics) unitByKey[metric.key] = metric.unit;

  return (
    <div className="bg-port-card border border-port-border rounded-xl p-6">
      <div className="flex items-center gap-2 mb-4">
        {icons}
        <h3 className="text-sm font-medium text-gray-400 uppercase tracking-wider">{title}</h3>
        <span className="text-xs text-gray-600 ml-1">({range})</span>
      </div>

      <ResponsiveContainer width="100%" height={220}>
        <ComposedChart title={chartTitle} desc={chartDesc} data={chartData} margin={{ top: 5, right: 40, bottom: 5, left: 0 }}>
          <CartesianGrid strokeDasharray="3 3" stroke={chartColors.grid} />
          <XAxis dataKey="date" tick={{ fill: chartColors.axis, fontSize: 11 }} interval="preserveStartEnd" />
          <YAxis
            yAxisId="metric"
            orientation="left"
            tick={{ fill: chartColors.axis, fontSize: 11 }}
            width={40}
            label={{ value: metricAxisLabel, angle: -90, position: 'insideLeft', fill: chartColors.axis, fontSize: 10 }}
          />
          <YAxis
            yAxisId="substance"
            orientation="right"
            tick={{ fill: chartColors.axis, fontSize: 11 }}
            width={40}
            label={{ value: substance.axisLabel, angle: 90, position: 'insideRight', fill: chartColors.axis, fontSize: 10 }}
          />
          <Tooltip content={<CustomTooltip unitByKey={unitByKey} />} />
          <Legend wrapperStyle={{ fontSize: 11, color: chartColors.axis }} />
          {metrics.map(metric => (
            <Line
              key={metric.key}
              yAxisId="metric"
              type="monotone"
              dataKey={metric.key}
              name={metric.name}
              stroke={chartColors[metric.stroke] ?? metric.stroke}
              strokeWidth={metric.strokeWidth ?? 2}
              strokeDasharray={metric.strokeDasharray}
              dot={false}
              connectNulls
            />
          ))}
          <Bar
            yAxisId="substance"
            dataKey="substance"
            name={substance.name}
            fill={chartColors[substance.fill]}
            opacity={0.7}
            maxBarSize={12}
          />
        </ComposedChart>
      </ResponsiveContainer>

      <p className="text-sm text-gray-400 mt-3 border-t border-port-border pt-3">{summarize(dailyData)}</p>
    </div>
  );
}
