import { Cigarette } from '../../icons';
import {
  getCustomNicotineProducts, getNicotineSummary, getDailyNicotine, logNicotine,
  removeNicotineEntry, updateNicotineEntry, addCustomNicotineProduct, updateCustomNicotineProduct, removeCustomNicotineProduct,
} from '../../../services/apiMeatspace.js';
import { FormField } from '../../ui/FormField';
import NicotineChart from '../NicotineChart';
import NicotineHealthCorrelation from '../NicotineHealthCorrelation';
import DraftNumber from '../../ui/DraftNumber';
import useSubstanceLog from '../useSubstanceLog';
import SubstanceLogTabShell from './SubstanceLogTabShell';

const HISTORY_COLUMNS = [
  { label: 'Product' },
  { label: 'mg/unit', headerClassName: 'text-right' },
  { label: 'Count', headerClassName: 'text-right' },
  { label: 'Total', headerClassName: 'text-right' }
];

const nicotineLog = {
  getSummary: getNicotineSummary,
  resources: ['nicotine'],
  entry: {
    read: getDailyNicotine,
    add: logNicotine,
    update: updateNicotineEntry,
    remove: removeNicotineEntry,
    emptyDraft: { product: '', mgPerUnit: '', count: 1 },
    canAdd: ({ mgPerUnit }) => Boolean(mgPerUnit),
    toPayload: ({ product, mgPerUnit }) => ({ product, mgPerUnit: parseFloat(mgPerUnit) }),
    fromRecord: item => ({ product: item.product || '', mgPerUnit: String(item.mgPerUnit || '') }),
    fromButton: ({ name, mgPerUnit }) => ({ product: name, mgPerUnit })
  },
  button: {
    read: getCustomNicotineProducts,
    add: addCustomNicotineProduct,
    update: (...args) => updateCustomNicotineProduct(...args),
    remove: removeCustomNicotineProduct,
    label: 'product',
    emptyDraft: { name: '', mgPerUnit: '' },
    toPayload: ({ name, mgPerUnit }) => ({ name, mgPerUnit: parseFloat(mgPerUnit) }),
    fromRecord: item => ({ name: item.name, mgPerUnit: String(item.mgPerUnit) }),
    validate: ({ name, mgPerUnit }) => {
      if (!name) return 'Name is required';
      const parsed = parseFloat(mgPerUnit);
      if (Number.isNaN(parsed) || parsed < 0.1 || parsed > 100) return 'mg must be between 0.1 and 100';
      return null;
    }
  }
};

function renderProductButtonFields(form, setForm, isNew) {
  const labelPrefix = isNew ? 'New product button' : 'Product button';
  const cls = `bg-port-bg border border-port-border rounded px-2 py-1.5 text-xs text-white${isNew ? ' placeholder-gray-600' : ''}`;
  return (
    <>
      <input type="text" value={form.name} onChange={e => setForm(f => ({ ...f, name: e.target.value }))} className={`flex-1 ${cls}`} placeholder={isNew ? 'New product name' : 'Name'} aria-label={`${labelPrefix} name`} />
      <input type="number" value={form.mgPerUnit} onChange={e => setForm(f => ({ ...f, mgPerUnit: e.target.value }))} className={`w-16 ${cls}`} placeholder="mg" aria-label={`${labelPrefix} milligrams per unit`} step="0.1" />
    </>
  );
}

export default function NicotineTab() {
  const log = useSubstanceLog(nicotineLog);
  const { refreshKey, chartView, setChartView, correlationData, entryForm: { product, mgPerUnit, count }, setEntryForm } = log;
  const inputCls = 'w-full bg-port-bg border border-port-border rounded px-2 py-1.5 text-xs text-white placeholder-gray-600';

  return (
    <SubstanceLogTabShell
      log={log}
      loadFailedMessage="Could not load nicotine history."
      summaryGapClass="gap-x-6"
      renderSummaryItems={s => (
        <>
          <div className="flex items-center gap-1.5">
            <Cigarette size={14} className="text-gray-500" />
            <span className="text-xs text-gray-500">Today</span>
            <span className="text-sm font-bold text-white">{s.today ?? 0}mg</span>
            <span className="text-xs text-gray-600">({s.todayCount ?? 0})</span>
          </div>
          <div className="flex items-center gap-1.5">
            <span className="text-xs text-gray-500">7d</span>
            <span className="text-sm font-semibold text-gray-300">{s.avg7day ?? 0}mg/d</span>
          </div>
          <div className="flex items-center gap-1.5">
            <span className="text-xs text-gray-500">30d</span>
            <span className="text-sm font-semibold text-gray-300">{s.avg30day ?? 0}mg/d</span>
          </div>
          <div className="flex items-center gap-1.5">
            <span className="text-xs text-gray-500">Week</span>
            <span className="text-sm font-semibold text-gray-300">{s.weeklyTotal ?? 0}mg</span>
          </div>
          <div className="flex items-center gap-1.5">
            <span className="text-xs text-gray-500">All-time</span>
            <span className="text-sm font-semibold text-gray-400">{s.allTimeAvg ?? 0}mg/d</span>
          </div>
        </>
      )}
      charts={(
        <>
          <NicotineChart onRefreshKey={refreshKey} onViewChange={setChartView} />
          {correlationData && <NicotineHealthCorrelation data={correlationData} range={chartView} />}
        </>
      )}
      chartsPosition="afterLog"
      logTitle="Log Nicotine"
      manageButtonsTitle="Manage product buttons"
      buttonsFailedMessage="Could not load your quick-add product buttons."
      buttonsFailedSpacingClass="mb-3"
      quickAddSpacingClass="mb-3"
      hideCustomFormWhenManaging
      renderButtonSummary={btn => <span className="text-xs text-gray-500">{btn.mgPerUnit}mg</span>}
      renderButtonEditFields={(form, setForm) => renderProductButtonFields(form, setForm, false)}
      renderButtonAddFields={(form, setForm) => renderProductButtonFields(form, setForm, true)}
      addButton={{
        iconOnly: true,
        ariaLabel: 'Add product',
        className: 'port-btn port-btn-tint pointer-coarse:min-h-11 pointer-coarse:min-w-11 px-3 py-1.5 rounded text-xs'
      }}
      buttonRemoveTitle="Delete"
      getButtonRemoveLabel={btn => `Delete ${btn.name}`}
      getButtonConfirmRemoveLabel={btn => `Confirm remove product button ${btn.name}`}
      customFormClassName="flex flex-wrap items-end gap-2 pt-2 border-t border-port-border/50"
      renderCustomEntryFields={() => (
        <>
          <FormField label="Product" className="flex-1 min-w-[100px]" labelClassName="block text-xs text-gray-500 mb-1">
            <input type="text" value={product} onChange={e => setEntryForm(f => ({ ...f, product: e.target.value }))} className={inputCls} placeholder="e.g. Stokes Pick" />
          </FormField>
          <FormField label="mg" className="w-16" labelClassName="block text-xs text-gray-500 mb-1">
            <input type="number" value={mgPerUnit} onChange={e => setEntryForm(f => ({ ...f, mgPerUnit: e.target.value }))} className={inputCls} placeholder="5" step="0.1" min="0.1" required />
          </FormField>
          <DraftNumber integer value={count} onCommit={value => setEntryForm(f => ({ ...f, count: value }))} min={1}>
            {(field) => (
              <FormField label="Qty" className="w-14" labelClassName="block text-xs text-gray-500 mb-1">
                <input type="number" className="w-full bg-port-bg border border-port-border rounded px-2 py-1.5 text-xs text-white" {...field} />
              </FormField>
            )}
          </DraftNumber>
        </>
      )}
      dateLabelClassName="block text-xs text-gray-500 mb-1"
      dateInputClassName="bg-port-bg border border-port-border rounded px-2 py-1.5 text-xs text-white"
      showDateReset
      canSubmitEntry={Boolean(mgPerUnit)}
      submitButtonClassName="port-studio-btn port-studio-btn-primary flex gap-1 min-h-[40px] pointer-coarse:min-h-11"
      submitIconSize={12}
      historyTitle="History"
      tableMinWidthClass="min-w-[500px]"
      columns={HISTORY_COLUMNS}
      getDayItems={entry => entry.nicotine?.items || []}
      renderDayTotal={entry => <span className="ml-2 text-xs font-bold text-port-accent">({entry.nicotine.totalMg}mg)</span>}
      renderEditCells={(form, setForm) => {
        const cellCls = 'px-2 py-1 bg-port-bg border border-port-border rounded text-xs text-white';
        return (
          <>
            <td className="px-3 py-1.5">
              <input type="text" value={form.product} onChange={e => setForm(f => ({ ...f, product: e.target.value }))} aria-label="Entry product" className={`w-full ${cellCls}`} />
            </td>
            <td className="px-3 py-1.5">
              <input type="number" value={form.mgPerUnit} onChange={e => setForm(f => ({ ...f, mgPerUnit: e.target.value }))} aria-label="Entry milligrams per unit" className={`w-16 text-right ${cellCls}`} step="0.1" />
            </td>
            <td className="px-3 py-1.5">
              <input type="number" value={form.count} onChange={e => setForm(f => ({ ...f, count: e.target.value }))} aria-label="Entry count" className={`w-14 text-right ${cellCls}`} min="1" />
            </td>
            <td className="px-3 py-1.5 text-right text-gray-500 text-xs">
              {Math.round(parseFloat(form.mgPerUnit || 0) * (parseInt(form.count, 10) || 1) * 100) / 100}mg
            </td>
          </>
        );
      }}
      renderRowCells={item => {
        const itemTotal = Math.round(item.mgPerUnit * (item.count || 1) * 100) / 100;
        return (
          <>
            <td className="px-3 py-1.5 text-gray-400">{item.product || 'Unnamed'}</td>
            <td className="px-3 py-1.5 text-right text-gray-300">{item.mgPerUnit}</td>
            <td className="px-3 py-1.5 text-right text-gray-300">{item.count > 1 ? item.count : 1}</td>
            <td className="px-3 py-1.5 text-right text-white font-medium">{itemTotal}mg</td>
          </>
        );
      }}
      removeEntryTitle="Delete"
      getEntryEditLabel={(entryDate, item) => `Edit ${item.product || 'product'} entry for ${entryDate}`}
      getEntryRemoveLabel={(entryDate, item) => `Delete ${item.product || 'product'} entry for ${entryDate}`}
      getEntryConfirmRemoveLabel={item => `Confirm remove nicotine entry ${item.product || ''}`}
    />
  );
}
