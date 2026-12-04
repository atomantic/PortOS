import { PiggyBank } from '../icons';
import Pill from '../ui/Pill';
import { Link } from '../../lib/router/index.js';
import { formatUsd } from '../../utils/formatters';

export const savingsTone = (savings) => (savings >= 0 ? 'text-port-success' : 'text-port-error');

const NO_FAMILIES = [];

// The three derived figures per plan, defined ONCE so the mobile cards, the
// desktop table and the Subscriptions page can't drift into showing different
// things (the first two already had: mobile was missing the totals row).
export const rowCells = (row, incomplete = false) => [
  { key: 'period', label: 'This period', value: row.configured ? formatUsd(row.periodCost) : null },
  { key: 'api', label: 'Est. API cost', value: formatUsd(row.apiCost) },
  {
    key: 'savings',
    label: 'Savings',
    value: row.configured ? formatUsd(row.savings, { signed: true }) : null,
    tone: row.configured ? savingsTone(row.savings) : undefined,
    suffix: !incomplete && row.configured && row.multiplier != null ? `${row.multiplier}×` : null
  }
];

const totalCells = (totals, incomplete = false) => [
  { key: 'period', label: 'This period', value: formatUsd(totals.periodCost) },
  { key: 'api', label: 'Est. API cost', value: formatUsd(totals.apiCost) },
  {
    key: 'savings',
    label: 'Savings',
    value: formatUsd(totals.savings, { signed: true }),
    tone: savingsTone(totals.savings),
    suffix: !incomplete && totals.savingsPercent != null ? `${totals.savingsPercent}%` : null
  }
];

// A plan whose API figure is not fully measured. Estimates for Antigravity (no
// token counts on disk) and killed sessions understate real usage, so the row
// says so instead of presenting a low number as a bargain-less plan.
const SOURCE_LABELS = { estimate: 'estimated', mixed: 'partly estimated' };
const SourceBadge = ({ source }) => (
  SOURCE_LABELS[source] ? <Pill tone="context" size="xs" className="ml-2">{SOURCE_LABELS[source]}</Pill> : null
);

export const NotPriced = () => <span className="text-gray-600">not priced</span>;

export function CellValue({ cell }) {
  return (
    <>
      <span className={cell.tone}>{cell.value ?? <NotPriced />}</span>
      {cell.suffix && <span className="text-[10px] text-gray-500 ml-1">{cell.suffix}</span>}
    </>
  );
}

// The monthly plan price as shown here. Prices are edited on the Subscriptions
// page; this card only reports what is recorded.
const MonthlyCost = ({ row }) => (row.monthlyCost > 0
  ? <span className="text-gray-300">{formatUsd(row.monthlyCost, { trimWhole: true })}/mo</span>
  : <NotPriced />);

/**
 * Per-family subscription savings against the cost report's API-rate estimate
 * for the same window. Read-only: plan prices are edited on the Subscriptions
 * page (`/models/subscriptions`), which owns the save path.
 *
 * `savings` is the `subscriptionSavings` block from GET /api/usage and already
 * carries every family (including unpriced ones), so this component never
 * fetches the family list separately.
 */
export default function SubscriptionSavingsCard({ savings }) {
  // A stable empty array, not a fresh `|| []` per render: it guards a payload
  // that carries no `families` (an older peer's report).
  const families = savings?.families ?? NO_FAMILIES;

  if (!savings) return null;

  const { totals, range } = savings;
  const windowLabel = range?.start
    ? `${range.start} → ${range.end} (${range.days} day${range.days === 1 ? '' : 's'})`
    : 'no usage recorded yet';

  return (
    <div className="bg-port-card border border-port-border rounded-xl p-3 sm:p-4 space-y-3">
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2">
        <div>
          <h3 className="text-sm font-medium text-gray-400 flex items-center gap-2">
            <PiggyBank size={16} className="text-port-accent" />
            Subscription vs. API Cost
          </h3>
          <p className="text-[10px] sm:text-xs text-gray-500 mt-0.5">
            What your quota plans cost over {windowLabel}, against the API-rate equivalent across instances marked as using subscriptions. Each shared plan is priced once.
          </p>
          {savings.costIncomplete && <p className="text-xs text-port-warning">Some subscription-covered usage or provider classifications are unavailable; API costs and savings are incomplete.</p>}
        </div>
        <div className="flex items-center gap-3 shrink-0">
          <Link to="/models/subscriptions" className="text-sm text-port-accent underline">Manage plans</Link>
          {savings.configured && (
            <div className="text-right">
              <div className={`text-xl font-bold ${savingsTone(totals.savings)}`}>
                {formatUsd(totals.savings, { signed: true })}
              </div>
              <div className="text-[10px] text-gray-500">
                {savings.costIncomplete ? 'estimated savings (partial)' : totals.savings >= 0 ? 'saved' : 'over API cost'}
                {!savings.costIncomplete && totals.multiplier != null && ` · ${totals.multiplier}×`}
              </div>
            </div>
          )}
        </div>
      </div>

      {families.length === 0 && (
        <p className="text-sm text-gray-500">
          No provider families to price — enable a Claude/Codex/Antigravity/Grok provider to record its plan cost.
        </p>
      )}

      {families.length > 0 && (
        <>
          {/* Mobile: one card per plan, so the numbers never need a sideways scroll. */}
          <div className="block sm:hidden space-y-2">
            {families.map((row) => (
              <div key={row.family} className="bg-port-bg border border-port-border rounded-lg p-3 space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-sm font-medium text-white truncate">
                    {row.label}
                    {!row.enabled && <Pill tone="context" size="xs" className="ml-2">disabled</Pill>}
                    <SourceBadge source={row.source} />
                  </span>
                  <span className="text-xs shrink-0"><MonthlyCost row={row} /></span>
                </div>
                <div className="grid grid-cols-3 gap-2 text-[11px] text-white">
                  {rowCells(row, savings.costIncomplete).map((cell) => (
                    <div key={cell.key}>
                      <span className="text-gray-500 block">{cell.label}</span>
                      <CellValue cell={cell} />
                    </div>
                  ))}
                </div>
              </div>
            ))}
            {savings.configured && (
              <div className="bg-port-bg border border-port-border rounded-lg p-3 space-y-2">
                <div className="flex items-center justify-between text-sm font-semibold text-white">
                  <span>Total</span>
                  <span className="text-gray-400 font-normal text-xs">{formatUsd(totals.monthlyCost, { trimWhole: true })}/mo</span>
                </div>
                <div className="grid grid-cols-3 gap-2 text-[11px] text-white">
                  {totalCells(totals, savings.costIncomplete).map((cell) => (
                    <div key={cell.key}>
                      <span className="text-gray-500 block">{cell.label}</span>
                      <CellValue cell={cell} />
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>

          {/* Desktop: table */}
          <div className="hidden sm:block overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="text-left text-xs text-gray-500 border-b border-port-border">
                  <th scope="col" className="py-2 pr-2 font-medium">Subscription</th>
                  <th scope="col" className="py-2 px-2 font-medium">Cost</th>
                  {rowCells(families[0]).map((cell) => (
                    <th scope="col" key={cell.key} className="py-2 px-2 font-medium text-right">{cell.label}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {families.map((row) => (
                  <tr key={row.family} className="border-t border-port-border text-white">
                    <td className="py-2 pr-2">
                      <span className="font-medium">{row.label}</span>
                      {!row.enabled && <Pill tone="context" size="xs" className="ml-2">disabled</Pill>}
                      <SourceBadge source={row.source} />
                    </td>
                    <td className="py-2 px-2">
                      <MonthlyCost row={row} />
                    </td>
                    {rowCells(row, savings.costIncomplete).map((cell) => (
                      <td key={cell.key} className="py-2 px-2 text-right text-gray-300">
                        <CellValue cell={cell} />
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
              {savings.configured && (
                <tfoot>
                  <tr className="border-t border-port-border font-semibold text-white">
                    <td className="py-2 pr-2">Total</td>
                    <td className="py-2 px-2 text-gray-400 font-normal">
                      {formatUsd(totals.monthlyCost, { trimWhole: true })}/mo
                    </td>
                    {totalCells(totals, savings.costIncomplete).map((cell) => (
                      <td key={cell.key} className="py-2 px-2 text-right">
                        <CellValue cell={cell} />
                      </td>
                    ))}
                  </tr>
                </tfoot>
              )}
            </table>
          </div>
        </>
      )}

      <p className="text-[10px] sm:text-xs text-gray-500">
        A plan&rsquo;s cost is prorated across the selected report window, so both sides of the comparison cover the same days.
        {savings.unmatchedApiCost > 0 && (
          <>
            {' '}<span className="text-gray-400">{formatUsd(savings.unmatchedApiCost)}</span> of estimated API cost came from
            usage not attributed to a configured subscription (including unknown peer providers and legacy rows) and is excluded from savings.
          </>
        )}
        {' '}Savings inherit the estimate&rsquo;s accuracy — rows badged estimated above understate real usage.
      </p>
    </div>
  );
}
