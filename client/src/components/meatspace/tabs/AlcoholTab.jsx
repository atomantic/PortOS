import { useState } from 'react';
import { Beer, AlertTriangle, TrendingDown, TrendingUp } from '../../icons';
import {
  getCustomDrinks, getAlcoholSummary, getDailyAlcohol, logAlcoholDrink,
  removeAlcoholDrink, updateAlcoholDrink, addCustomDrink, updateCustomDrink, removeCustomDrink,
} from '../../../services/apiMeatspace.js';
import { FormField } from '../../ui/FormField';
import AlcoholChart from '../AlcoholChart';
import AlcoholHrvCorrelation from '../AlcoholHrvCorrelation';
import StandardDrinkCalculator from '../StandardDrinkCalculator';
import DraftNumber from '../../ui/DraftNumber';
import useSubstanceLog from '../useSubstanceLog';
import SubstanceLogTabShell from './SubstanceLogTabShell';
import { ML_PER_OZ, computeStandardDrinks } from '../../../../../server/lib/alcoholUnits.js';

const toOz = (value, unit) => unit === 'ml' ? value / ML_PER_OZ : value;
const RISK_COLORS = { low: 'text-port-success', moderate: 'text-port-warning', high: 'text-port-error' };
const RISK_BG = { low: 'bg-port-success/10 border-port-success/30', moderate: 'bg-port-warning/10 border-port-warning/30', high: 'bg-port-error/10 border-port-error/30' };
const gramTone = (grams, fallback) => grams > 40 ? 'text-port-error' : grams > 10 ? 'text-port-warning' : fallback;

const HISTORY_COLUMNS = [
  { label: 'Name' },
  { label: 'Oz', headerClassName: 'text-right' },
  { label: 'ABV%', headerClassName: 'text-right' },
  { label: 'Count', headerClassName: 'text-right' },
  { label: 'Std Drinks', headerClassName: 'text-right' }
];

const computeStdDrinks = (oz, abv, count) => computeStandardDrinks((oz || 0) * (count || 1), abv || 0);
const roundedOz = (value, unit) => Math.round(toOz(parseFloat(value), unit) * 100) / 100;
const toDrinkPayload = ({ name, oz, abv, volumeUnit }) => ({ name, oz: roundedOz(oz, volumeUnit), abv: parseFloat(abv) });

const alcoholLog = {
  getSummary: getAlcoholSummary,
  resources: ['alcohol'],
  entry: {
    read: getDailyAlcohol,
    add: logAlcoholDrink,
    update: updateAlcoholDrink,
    remove: removeAlcoholDrink,
    emptyDraft: { name: '', oz: '', abv: '', count: 1 },
    canAdd: ({ oz, abv }) => Boolean(oz && abv),
    toPayload: toDrinkPayload,
    fromRecord: drink => ({ name: drink.name || '', oz: String(drink.oz || ''), abv: String(drink.abv || ''), volumeUnit: 'oz' }),
    fromButton: ({ name, oz, abv }) => ({ name, oz, abv })
  },
  button: {
    read: getCustomDrinks,
    add: (...args) => addCustomDrink(...args),
    update: (...args) => updateCustomDrink(...args),
    remove: removeCustomDrink,
    label: 'drink',
    emptyDraft: { name: '', oz: '', abv: '', volumeUnit: 'oz' },
    toPayload: toDrinkPayload,
    fromRecord: drink => ({ name: drink.name, oz: String(drink.oz), abv: String(drink.abv), volumeUnit: 'oz' }),
    validate: ({ name, oz, abv, volumeUnit }) => {
      const parsedVol = parseFloat(oz);
      const parsedAbv = parseFloat(abv);
      if (!name) return 'Name is required';
      const maxVol = volumeUnit === 'ml' ? Math.round(1000 * ML_PER_OZ) : 1000;
      if (Number.isNaN(parsedVol) || parsedVol < 0.1 || parsedVol > maxVol) return `Volume must be between 0.1 and ${maxVol} ${volumeUnit}`;
      if (Number.isNaN(parsedAbv) || parsedAbv < 0 || parsedAbv > 100) return 'ABV must be between 0 and 100';
      return null;
    }
  }
};

function renderDrinkButtonFields(form, setForm, isNew) {
  const unit = form.volumeUnit;
  const labelPrefix = isNew ? 'New drink button' : 'Drink button';
  const cls = `px-2 py-1.5 bg-port-bg border border-port-border rounded-lg text-xs text-white${isNew ? ' placeholder-gray-600' : ''}`;
  return (
    <>
      <input type="text" value={form.name} onChange={e => setForm(f => ({ ...f, name: e.target.value }))} placeholder={isNew ? 'New button name' : 'Name'} aria-label={`${labelPrefix} name`} className={`flex-1 ${cls}`} />
      <input type="number" step="0.1" min="0.1" value={form.oz} onChange={e => setForm(f => ({ ...f, oz: e.target.value }))} placeholder={unit === 'oz' ? 'Oz' : 'mL'} aria-label={`${labelPrefix} volume in ${unit}`} className={`w-16 text-right ${cls}`} />
      <button
        type="button"
        onClick={() => setForm(f => ({ ...f, volumeUnit: f.volumeUnit === 'oz' ? 'ml' : 'oz' }))}
        className="px-1.5 py-1 text-[10px] pointer-coarse:min-h-11 pointer-coarse:min-w-11 font-medium rounded bg-port-border/50 text-gray-400 hover:text-port-accent hover:bg-port-accent/10 transition-colors"
        aria-label={`Switch ${isNew ? 'new ' : ''}drink button volume unit, currently ${unit}`}
      >
        {unit}
      </button>
      <input type="number" step="0.1" min="0" max="100" value={form.abv} onChange={e => setForm(f => ({ ...f, abv: e.target.value }))} placeholder="ABV%" aria-label={`${labelPrefix} ABV percent`} className={`w-16 text-right ${cls}`} />
    </>
  );
}

export default function AlcoholTab() {
  const log = useSubstanceLog(alcoholLog);
  const { summary, refreshKey, chartView, setChartView, correlationData, entryForm: { name, oz, abv, count }, setEntryForm, buttonForm } = log;
  const [volumeUnit, setVolumeUnit] = useState('oz');
  const inputCls = 'w-full px-3 py-2 bg-port-bg border border-port-border rounded-lg text-sm text-white placeholder-gray-600';

  return (
    <SubstanceLogTabShell
      log={log}
      loadFailedMessage="Could not load drink history."
      renderSummaryItems={s => (
        <>
          <div className="flex items-center gap-1.5">
            <Beer size={14} className="text-port-accent" />
            <span className="text-xs text-gray-500">Today</span>
            <span className={`text-sm font-bold ${gramTone(s.grams?.today, 'text-white')}`}>{s.grams?.today ?? 0}g</span>
            <span className="text-xs text-gray-600">({s.today} drinks)</span>
          </div>
          <div className="flex items-center gap-1.5">
            <span className="text-xs text-gray-500">7d</span>
            <span className={`text-sm font-semibold ${gramTone(s.grams?.avg7day, 'text-gray-300')}`}>{s.grams?.avg7day ?? 0}g/d</span>
          </div>
          <div className="flex items-center gap-1.5">
            <span className="text-xs text-gray-500">30d</span>
            <span className={`text-sm font-semibold ${gramTone(s.grams?.avg30day, 'text-gray-300')}`}>{s.grams?.avg30day ?? 0}g/d</span>
          </div>
          <div className="flex items-center gap-1.5">
            <span className="text-xs text-gray-500">Week</span>
            <span className={`text-sm font-semibold ${s.weeklyTotal > s.thresholds?.weeklyMax ? 'text-port-error' : 'text-gray-300'}`}>{s.grams?.weeklyTotal ?? 0}g</span>
            <span className="text-xs text-gray-600">/ {s.gramThresholds?.weeklyMax ?? 196}g</span>
          </div>
          <div className="flex items-center gap-1.5">
            <span className="text-xs text-gray-500">All-time</span>
            <span className={`text-sm font-semibold ${gramTone(s.grams?.allTimeAvg, 'text-gray-400')}`}>{s.grams?.allTimeAvg ?? 0}g/d</span>
          </div>
        </>
      )}
      renderSummaryBadge={s => (
        <span className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs font-medium border ${RISK_BG[s.riskLevel]}`}>
          {s.riskLevel === 'high' && <AlertTriangle size={10} />}
          {s.riskLevel === 'low' && <TrendingDown size={10} />}
          {s.riskLevel === 'moderate' && <TrendingUp size={10} />}
          <span className={RISK_COLORS[s.riskLevel]}>{s.riskLevel === 'low' ? 'Low' : s.riskLevel === 'moderate' ? 'Moderate' : 'High'}</span>
        </span>
      )}
      charts={(
        <>
          <AlcoholChart sex={summary?.sex} onRefreshKey={refreshKey} onViewChange={setChartView} />
          {correlationData && <AlcoholHrvCorrelation data={correlationData} range={chartView} />}
        </>
      )}
      logTitle="Log a Drink"
      manageButtonsTitle="Manage quick-add buttons"
      buttonsFailedMessage="Could not load your quick-add drink buttons."
      renderButtonSummary={drink => (
        <>
          <span className="text-xs text-gray-500">{drink.oz}oz</span>
          <span className="text-xs text-gray-500">{drink.abv}%</span>
        </>
      )}
      renderButtonEditFields={(form, setForm) => renderDrinkButtonFields(form, setForm, false)}
      renderButtonAddFields={(form, setForm) => renderDrinkButtonFields(form, setForm, true)}
      addButton={{
        label: 'Add',
        disabled: !buttonForm.name || !buttonForm.oz || buttonForm.abv === '' || Number.isNaN(parseFloat(buttonForm.abv)),
        className: 'port-studio-btn port-studio-btn-primary flex gap-1'
      }}
      getButtonRemoveLabel={drink => `Remove ${drink.name}`}
      getButtonConfirmRemoveLabel={drink => `Confirm remove quick-add button ${drink.name}`}
      customFormClassName="grid grid-cols-2 md:grid-cols-[minmax(8rem,1fr)_5rem_5rem_4rem_9rem_auto] items-end gap-3"
      customAddExtraFields={{ volumeUnit }}
      renderCustomEntryFields={() => (
        <>
          <FormField className="col-span-2 md:col-span-1" label="Name (optional)" labelClassName="text-xs text-gray-500 block mb-1">
            <input type="text" value={name} onChange={e => setEntryForm(f => ({ ...f, name: e.target.value }))} placeholder="e.g., Hazy IPA" className={inputCls} />
          </FormField>
          <div>
            <div className="flex items-center gap-1.5 mb-1">
              <label htmlFor="alcohol-volume" className="text-xs text-gray-500">Volume</label>
              <button
                type="button"
                onClick={() => setVolumeUnit(u => u === 'oz' ? 'ml' : 'oz')}
                className="px-1.5 py-0.5 text-[10px] pointer-coarse:min-h-11 pointer-coarse:min-w-11 font-medium rounded bg-port-border/50 text-gray-400 hover:text-port-accent hover:bg-port-accent/10 transition-colors"
              >
                {volumeUnit}
              </button>
            </div>
            <input id="alcohol-volume" type="number" step="0.1" min="0.1" value={oz} onChange={e => setEntryForm(f => ({ ...f, oz: e.target.value }))} required placeholder={volumeUnit === 'oz' ? '12' : '355'} className={inputCls} />
          </div>
          <FormField label="ABV %" labelClassName="text-xs text-gray-500 block mb-1">
            <input type="number" step="0.1" min="0" max="100" value={abv} onChange={e => setEntryForm(f => ({ ...f, abv: e.target.value }))} required placeholder="5" className={inputCls} />
          </FormField>
          <DraftNumber integer min={1} max={20} value={count} onCommit={value => setEntryForm(f => ({ ...f, count: value }))}>
            {(field) => (
              <FormField label="Count" labelClassName="text-xs text-gray-500 block mb-1">
                <input type="number" className="w-full px-3 py-2 bg-port-bg border border-port-border rounded-lg text-sm text-white" {...field} />
              </FormField>
            )}
          </DraftNumber>
        </>
      )}
      dateFieldClassName="col-span-2 md:col-span-1"
      canSubmitEntry={Boolean(oz && abv)}
      historyTitle="All Drink Entries"
      columns={HISTORY_COLUMNS}
      getDayItems={entry => entry.alcohol?.drinks || []}
      renderDayTotal={(entry, s) => (
        <span className={`ml-2 text-xs font-bold ${entry.alcohol.standardDrinks > (s?.thresholds?.dailyMax || 2) ? 'text-port-error' : 'text-port-accent'}`}>
          ({entry.alcohol.standardDrinks} total)
        </span>
      )}
      renderEditCells={(form, setForm) => {
        const unit = form.volumeUnit;
        const cellCls = 'px-2 py-1 bg-port-bg border border-port-border rounded text-xs text-white';
        return (
          <>
            <td className="px-3 py-1.5">
              <input type="text" value={form.name} onChange={e => setForm(f => ({ ...f, name: e.target.value }))} aria-label="Entry name" className={`w-full ${cellCls}`} />
            </td>
            <td className="px-3 py-1.5">
              <div className="flex items-center gap-1">
                <input type="number" step="0.1" min="0.1" value={form.oz} onChange={e => setForm(f => ({ ...f, oz: e.target.value }))} aria-label={`Entry volume in ${unit}`} className={`w-16 text-right ${cellCls}`} />
                <button
                  type="button"
                  onClick={() => setForm(f => ({ ...f, volumeUnit: f.volumeUnit === 'oz' ? 'ml' : 'oz' }))}
                  className="px-1 py-0.5 text-[10px] pointer-coarse:min-h-11 pointer-coarse:min-w-11 font-medium rounded bg-port-border/50 text-gray-400 hover:text-port-accent hover:bg-port-accent/10 transition-colors"
                  aria-label={`Switch entry volume unit, currently ${unit}`}
                >
                  {unit}
                </button>
              </div>
            </td>
            <td className="px-3 py-1.5">
              <input type="number" step="0.1" min="0" max="100" value={form.abv} onChange={e => setForm(f => ({ ...f, abv: e.target.value }))} aria-label="Entry ABV percent" className={`w-16 text-right ${cellCls}`} />
            </td>
            <td className="px-3 py-1.5">
              <input type="number" min="1" max="100" value={form.count} onChange={e => setForm(f => ({ ...f, count: e.target.value }))} aria-label="Entry count" className={`w-14 text-right ${cellCls}`} />
            </td>
            <td className="px-3 py-1.5 text-right text-gray-500 text-xs">
              {computeStdDrinks(toOz(parseFloat(form.oz), unit), parseFloat(form.abv), parseInt(form.count, 10) || 1)}
            </td>
          </>
        );
      }}
      renderRowCells={drink => (
        <>
          <td className="px-3 py-1.5 text-gray-400">{drink.name || 'Unnamed'}</td>
          <td className="px-3 py-1.5 text-right text-gray-300">{drink.oz}</td>
          <td className="px-3 py-1.5 text-right text-gray-300">{drink.abv}%</td>
          <td className="px-3 py-1.5 text-right text-gray-300">{drink.count > 1 ? drink.count : 1}</td>
          <td className="px-3 py-1.5 text-right text-gray-400">{computeStdDrinks(drink.oz, drink.abv, drink.count)}</td>
        </>
      )}
      editEntryTitle="Edit drink"
      removeEntryTitle="Remove drink"
      getEntryEditLabel={(entryDate, drink) => `Edit ${drink.name || 'drink'} entry for ${entryDate}`}
      getEntryRemoveLabel={(entryDate, drink) => `Remove ${drink.name || 'drink'} entry for ${entryDate}`}
      getEntryConfirmRemoveLabel={drink => `Confirm remove drink ${drink.name || 'entry'}`}
      footer={<StandardDrinkCalculator />}
    />
  );
}
