import { useState } from 'react';
import { Plus, Trash2, Pencil, Check, X, Settings } from '../../icons';
import { pluralize } from '../../../lib/textUtils';
import { todayKeyInTimezone } from '../../../lib/timezone';
import useUserTimezone from '../../../hooks/useUserTimezone';
import BrailleSpinner from '../../BrailleSpinner';
import { StackedCardsSkeleton } from '../../ui/TabSkeleton';
import LoadFailureNotice from '../LoadFailureNotice';
import ConfirmButtonPair from '../../ui/ConfirmButtonPair';
import { FormField } from '../../ui/FormField';
import { dayOfWeek } from '../constants';

const ICON_BTN = 'min-h-[44px] min-w-[44px] inline-flex items-center justify-center';

export default function SubstanceLogTabShell({
  log, loadFailedMessage, summaryGapClass = 'gap-x-5', renderSummaryItems, renderSummaryBadge,
  charts, chartsPosition = 'beforeLog', logTitle, manageButtonsTitle, buttonsFailedMessage,
  buttonsFailedSpacingClass = 'mb-4', quickAddSpacingClass = 'mb-4', hideCustomFormWhenManaging = false,
  renderButtonSummary, renderButtonEditFields, renderButtonAddFields, addButton,
  buttonRemoveTitle = 'Remove', getButtonRemoveLabel, getButtonConfirmRemoveLabel,
  customFormClassName, customAddExtraFields, renderCustomEntryFields,
  dateFieldClassName, dateLabelClassName = 'text-xs text-gray-500 block mb-1',
  dateInputClassName = 'w-full px-3 py-2 bg-port-bg border border-port-border rounded-lg text-sm text-white',
  showDateReset = false, canSubmitEntry,
  submitButtonClassName = 'port-btn port-btn-primary col-span-2 md:col-span-1 flex gap-2 min-h-[40px] pointer-coarse:min-h-11',
  submitIconSize = 16, historyTitle, tableMinWidthClass = 'min-w-[600px]', columns,
  getDayItems, renderDayTotal, renderEditCells, renderRowCells,
  editEntryTitle = 'Edit', removeEntryTitle = 'Remove',
  getEntryEditLabel, getEntryRemoveLabel, getEntryConfirmRemoveLabel, footer
}) {
  const {
    summary, loading, loadFailed, logging, fetchData,
    totalDays, visibleEntries, remainingDays, loadMoreDays,
    editingKey, editForm, setEditForm,
    handleQuickAdd, handleCustomAdd, handleRemove, startEdit, cancelEdit, saveEdit,
    buttons, buttonsFailed, fetchButtons, managingButtons, setManagingButtons,
    editingButtonIdx, buttonForm, setButtonForm, handleAddButton,
    startEditButton, saveEditButton, cancelEditButton, handleRemoveButton,
    isConfirming, requestDelete, cancelDelete, confirmDelete
  } = log;

  // The server's "today" for the summary, read at each use: a tab left open
  // overnight must not log this morning's entry on yesterday.
  const timezone = useUserTimezone();
  const today = todayKeyInTimezone(timezone);
  const [pickedDate, setPickedDate] = useState(null);
  const date = pickedDate ?? today;
  const logDate = () => pickedDate ?? todayKeyInTimezone(timezone);

  if (loading) {
    return <StackedCardsSkeleton label="Loading substance log" cards={3} />;
  }

  const isManaging = Boolean(buttons && managingButtons);
  const chartsSection = charts ? <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">{charts}</div> : null;

  return (
    <div className="space-y-4">
      {loadFailed && <LoadFailureNotice message={loadFailedMessage} onRetry={fetchData} />}

      {summary && (
        <div className={`flex flex-wrap items-center ${summaryGapClass} gap-y-1 px-4 py-2 bg-port-card border border-port-border rounded-lg`}>
          {renderSummaryItems(summary)}
          {renderSummaryBadge?.(summary)}
        </div>
      )}

      {chartsPosition === 'beforeLog' && chartsSection}

      <div className="bg-port-card border border-port-border rounded-xl p-4">
        <div className="flex items-center justify-between mb-3">
          <h2 className="text-sm font-medium text-gray-400 uppercase tracking-wider">{logTitle}</h2>
          {buttons && (
            <button
              type="button"
              aria-expanded={managingButtons}
              onClick={() => setManagingButtons(v => !v)}
              className={`flex items-center gap-1 px-2 py-1 text-xs rounded-lg transition-colors pointer-coarse:min-h-11 ${
                managingButtons ? 'bg-port-accent/20 text-port-accent' : 'text-gray-500 hover:text-gray-300'
              }`}
              title={manageButtonsTitle}
            >
              <Settings size={14} />
              {managingButtons ? 'Done' : 'Manage'}
            </button>
          )}
        </div>

        {buttonsFailed && (
          <div className={buttonsFailedSpacingClass}>
            <LoadFailureNotice message={buttonsFailedMessage} onRetry={fetchButtons} />
          </div>
        )}

        {buttons && !managingButtons && (
          <div className={`flex flex-wrap gap-2 ${quickAddSpacingClass}`}>
            {buttons.map((btn, idx) => (
              <button
                key={`${btn.name}-${idx}`}
                type="button"
                onClick={() => handleQuickAdd(btn, logDate())}
                disabled={logging}
                className="flex items-center gap-1 px-3 py-2 min-h-[40px] pointer-coarse:min-h-11 text-xs bg-port-border/50 text-gray-300 rounded-lg hover:bg-port-accent/10 hover:text-port-accent transition-colors disabled:opacity-50"
              >
                <Plus size={12} />
                {btn.name}
              </button>
            ))}
          </div>
        )}

        {isManaging && (
          <div className={hideCustomFormWhenManaging ? 'space-y-2' : 'mb-4 space-y-2'}>
            {buttons.map((btn, idx) => (
              <div key={`manage-${idx}`} className="flex flex-wrap items-center gap-2 min-w-0">
                {editingButtonIdx === idx ? (
                  <>
                    {renderButtonEditFields(buttonForm, setButtonForm)}
                    <button type="button" onClick={saveEditButton} className={`${ICON_BTN} p-1.5 text-port-success hover:text-port-success/80`} title="Save" aria-label="Save">
                      <Check size={14} />
                    </button>
                    <button type="button" onClick={cancelEditButton} className={`${ICON_BTN} p-1.5 text-gray-500 hover:text-gray-300`} title="Cancel" aria-label="Cancel">
                      <X size={14} />
                    </button>
                  </>
                ) : (
                  <>
                    <span className="flex-1 text-xs text-gray-300">{btn.name}</span>
                    {renderButtonSummary(btn)}
                    <button type="button" onClick={() => startEditButton(idx)} className={`${ICON_BTN} p-1.5 text-gray-600 hover:text-port-accent`} title="Edit" aria-label={`Edit ${btn.name}`}>
                      <Pencil size={12} />
                    </button>
                    {isConfirming(`btn:${idx}`) ? (
                      <ConfirmButtonPair
                        prompt="Remove?"
                        confirmText="Remove"
                        confirmIcon={Trash2}
                        ariaLabel={getButtonConfirmRemoveLabel(btn)}
                        onConfirm={() => confirmDelete(() => handleRemoveButton(idx))}
                        onCancel={cancelDelete}
                      />
                    ) : (
                      <button type="button" onClick={() => requestDelete(`btn:${idx}`)} className={`${ICON_BTN} p-1.5 text-gray-600 hover:text-port-error`} title={buttonRemoveTitle} aria-label={getButtonRemoveLabel(btn)}>
                        <Trash2 size={12} />
                      </button>
                    )}
                  </>
                )}
              </div>
            ))}
            {editingButtonIdx === null && (
              <form onSubmit={handleAddButton} className="flex flex-wrap items-center gap-2 min-w-0 pt-2 border-t border-port-border/50">
                {renderButtonAddFields(buttonForm, setButtonForm)}
                {addButton.iconOnly ? (
                  <button type="submit" aria-label={addButton.ariaLabel} className={addButton.className}>
                    <Plus size={14} />
                  </button>
                ) : (
                  <button type="submit" disabled={addButton.disabled} className={addButton.className}>
                    <Plus size={12} />
                    {addButton.label}
                  </button>
                )}
              </form>
            )}
          </div>
        )}

        {!(hideCustomFormWhenManaging && isManaging) && (
          <form onSubmit={e => handleCustomAdd(e, logDate(), customAddExtraFields)} className={customFormClassName}>
            {renderCustomEntryFields()}
            <FormField className={dateFieldClassName} label="Date" labelClassName={dateLabelClassName}>
              <input type="date" value={date} onChange={e => setPickedDate(e.target.value === today ? null : e.target.value || null)} className={dateInputClassName} />
            </FormField>
            {showDateReset && date !== today && (
              <button
                type="button"
                onClick={() => setPickedDate(null)}
                className="px-2.5 py-1.5 min-h-[40px] border border-port-accent/40 rounded-lg text-xs text-port-accent hover:bg-port-accent/10 pointer-coarse:min-h-11"
              >
                Reset
              </button>
            )}
            <button type="submit" disabled={logging || !canSubmitEntry} className={submitButtonClassName}>
              {logging ? <BrailleSpinner /> : <Plus size={submitIconSize} />}
              Log
            </button>
          </form>
        )}
      </div>

      {chartsPosition === 'afterLog' && chartsSection}

      {totalDays > 0 && (
        <div className="bg-port-card border border-port-border rounded-xl p-4">
          <h2 className="text-sm font-medium text-gray-400 uppercase tracking-wider mb-3">
            {historyTitle} ({pluralize(totalDays, 'day')})
          </h2>
          <div className="max-h-dvh-cap [--dvh-cap:70dvh] overflow-x-auto overflow-y-auto rounded-lg border border-port-border [--port-sticky-top-offset:2.5rem]">
            <table className={`w-full text-sm ${tableMinWidthClass}`}>
              <thead className="sticky top-0 bg-port-card z-10">
                <tr className="border-b border-port-border text-left text-xs text-gray-500 uppercase">
                  <th scope="col" className="px-3 py-2">Date</th>
                  {columns.map(col => (
                    <th key={col.label} scope="col" className={`px-3 py-2 ${col.headerClassName || ''}`}>{col.label}</th>
                  ))}
                  <th scope="col" className="px-3 py-2 text-right w-20">Actions</th>
                </tr>
              </thead>
              <tbody>
                {visibleEntries.map(entry =>
                  getDayItems(entry).map((item, idx) => {
                    const key = `${entry.date}:${idx}`;
                    const isEditing = editingKey === key;
                    return (
                      <tr key={key} className={`border-b border-port-border/50 hover:bg-port-border/20 ${idx === 0 ? 'border-t border-port-border' : ''}`}>
                        <td className="px-3 py-1.5">
                          {isEditing ? (
                            <input
                              type="date"
                              value={editForm.date}
                              onChange={e => setEditForm(f => ({ ...f, date: e.target.value }))}
                              aria-label="Entry date"
                              className="bg-port-bg border border-port-border rounded px-2 py-1 text-xs text-white"
                            />
                          ) : idx === 0 ? (
                            <div>
                              <span className="text-gray-500 text-xs w-7 inline-block">{dayOfWeek(entry.date)}</span>
                              <span className="text-gray-300 font-medium">{entry.date}</span>
                              {renderDayTotal(entry, summary)}
                            </div>
                          ) : (
                            <span className="sr-only">{entry.date}</span>
                          )}
                        </td>
                        {isEditing ? renderEditCells(editForm, setEditForm) : renderRowCells(item)}
                        <td className="px-3 py-1.5 text-right">
                          <div className="flex items-center justify-end gap-2">
                            {isEditing ? (
                              <>
                                <button type="button" onClick={saveEdit} className={`${ICON_BTN} p-1 text-port-success hover:text-port-success/80 transition-colors`} title="Save" aria-label="Save">
                                  <Check size={14} />
                                </button>
                                <button type="button" onClick={cancelEdit} className={`${ICON_BTN} p-1 text-gray-500 hover:text-gray-300 transition-colors`} title="Cancel" aria-label="Cancel">
                                  <X size={14} />
                                </button>
                              </>
                            ) : (
                              <>
                                <button type="button" onClick={() => startEdit(entry.date, idx, item)} className={`${ICON_BTN} p-1 text-gray-600 hover:text-port-accent transition-colors`} title={editEntryTitle} aria-label={getEntryEditLabel(entry.date, item)}>
                                  <Pencil size={12} />
                                </button>
                                {isConfirming(key) ? (
                                  <ConfirmButtonPair
                                    prompt="Remove?"
                                    confirmText="Remove"
                                    confirmIcon={Trash2}
                                    ariaLabel={getEntryConfirmRemoveLabel(item)}
                                    onConfirm={() => confirmDelete(() => handleRemove(entry.date, idx, item.id))}
                                    onCancel={cancelDelete}
                                  />
                                ) : (
                                  <button type="button" onClick={() => requestDelete(key)} className={`${ICON_BTN} p-1 text-gray-600 hover:text-port-error transition-colors`} title={removeEntryTitle} aria-label={getEntryRemoveLabel(entry.date, item)}>
                                    <Trash2 size={12} />
                                  </button>
                                )}
                              </>
                            )}
                          </div>
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
          {remainingDays > 0 && (
            <button
              type="button"
              onClick={loadMoreDays}
              className="mt-3 w-full py-2 text-sm text-port-accent hover:text-port-accent/80 border border-port-border rounded-lg hover:bg-port-border/20 transition-colors"
            >
              Load More ({pluralize(remainingDays, 'day')} remaining)
            </button>
          )}
        </div>
      )}

      {footer}
    </div>
  );
}
