import { useState, useEffect } from 'react';
import { Link } from '../../../lib/router/index.js';
import { Dna, Calendar, Pencil, Check, X, Trash2 } from '../../icons';
import {
  setMeatspaceBirthDate,
  getMeatspaceBirthDate,
  getEpigeneticTests,
  removeEpigeneticTest,
} from '../../../services/apiMeatspace.js';
import BrailleSpinner from '../../BrailleSpinner';
import ProvenanceChip from '../../ui/ProvenanceChip';
import LoadFailureNotice, { RefreshFailureNotice } from '../LoadFailureNotice';
import { useMeatspaceResource } from '../useMeatspaceResource';
import ConfirmButtonPair from '../../ui/ConfirmButtonPair';
import CollapsibleListItem from '../../ui/CollapsibleListItem';
import useConfirmDelete from '../../../hooks/useConfirmDelete';
import useSwapFocus from '../../../hooks/useSwapFocus.js';

function BirthDateSection({ birthDate, onUpdate }) {
  const [editing, setEditing] = useState(false);
  const editRef = useSwapFocus(editing);
  const [input, setInput] = useState(birthDate || '');
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!editing) setInput(birthDate || '');
  }, [birthDate, editing]);

  const handleSave = async () => {
    if (!input) return;
    setSaving(true);
    const result = await setMeatspaceBirthDate(input).catch(() => null);
    setSaving(false);
    if (result) {
      onUpdate(input);
      setEditing(false);
    }
  };

  const handleCancel = () => {
    setInput(birthDate || '');
    setEditing(false);
  };

  const age = birthDate ? (() => {
    const birth = new Date(birthDate);
    const now = new Date();
    const years = (now - birth) / (365.25 * 24 * 60 * 60 * 1000);
    return Math.floor(years);
  })() : null;

  return (
    <div className="bg-port-card border border-port-border rounded-xl p-6">
      <div className="flex items-center gap-2 mb-4">
        <Calendar size={18} className="text-port-accent" />
        <h2 className="text-sm font-medium text-gray-400 uppercase tracking-wider">Birth Date</h2>
      </div>
      {editing || !birthDate ? (
        <div>
        {!birthDate && <p className="text-gray-500 text-sm mb-3">No birth date set. Required for life calendar and death clock calculations.</p>}
        <div className="flex items-center gap-3">
          <input
            ref={editRef}
            type="date"
            aria-label="Birth date"
            value={input}
            onChange={(e) => setInput(e.target.value)}
            className="bg-port-bg border border-port-border rounded px-3 py-2 text-white font-mono text-lg focus:border-port-accent focus:outline-none"
          />
          <button
            aria-label="Save birth date"
            onClick={handleSave}
            disabled={saving || !input}
            className="pointer-coarse:min-h-11 pointer-coarse:min-w-11 p-2 rounded bg-port-success/20 text-port-success hover:bg-port-success/30 disabled:opacity-50"
          >
            <Check size={16} />
          </button>
          {birthDate && (
            <button
              aria-label="Cancel birth date edit"
              onClick={handleCancel}
              className="pointer-coarse:min-h-11 pointer-coarse:min-w-11 p-2 rounded bg-port-error/20 text-port-error hover:bg-port-error/30"
            >
              <X size={16} />
            </button>
          )}
        </div>
        </div>
      ) : (
        <div className="flex items-center gap-4">
          <div>
            <p className="text-2xl font-mono font-bold text-white">{birthDate}</p>
            {age != null && (
              <div className="text-sm text-gray-500 mt-1 flex items-center gap-2">
                <span>Chronological age: {age} years</span>
                <ProvenanceChip
                  level="data-backed"
                  explainer="Counted directly from the birth date on record — a fact, not an estimate."
                  whatWouldChange="Correcting the birth date above."
                />
              </div>
            )}
          </div>
          <button
            ref={editRef}
            aria-label="Edit birth date"
            onClick={() => setEditing(true)}
            className="pointer-coarse:min-h-11 pointer-coarse:min-w-11 p-2 rounded text-gray-500 hover:text-gray-300 hover:bg-port-border/50"
          >
            <Pencil size={14} />
          </button>
        </div>
      )}
    </div>
  );
}

const fetchBirthDate = () => getMeatspaceBirthDate({ silent: true });
const fetchEpigenetic = () => getEpigeneticTests({ silent: true });

export default function AgeTab() {
  // The death clock reloads on birth-date changes, so the birth date follows both channels.
  const {
    data: birthData, loading: birthLoading, failed: birthFailed, refreshFailed: birthRefreshFailed,
    refetch: refetchBirth, updateData: updateBirth
  } = useMeatspaceResource([], fetchBirthDate, { deathClock: true });
  const {
    data: epigeneticData, loading: epigeneticLoading, failed: epigeneticFailed, refreshFailed: epigeneticRefreshFailed,
    refetch: refetchEpigenetic, updateData: updateEpigenetic
  } = useMeatspaceResource('epigenetic', fetchEpigenetic);
  const [removingId, setRemovingId] = useState(null);
  const { isConfirming, requestDelete, cancelDelete, confirmDelete } = useConfirmDelete();

  const loading = birthLoading || epigeneticLoading;
  const birthDate = birthData?.birthDate || null;

  if (loading) {
    return (
      <div className="flex justify-center py-12">
        <BrailleSpinner text="Loading age data" />
      </div>
    );
  }

  const epigeneticTests = epigeneticData?.tests || [];
  const latestEpigenetic = epigeneticTests[epigeneticTests.length - 1];

  return (
    <div className="space-y-6">
      <RefreshFailureNotice what="the birth date" show={birthRefreshFailed} onRetry={refetchBirth} />
      {birthFailed ? (
        <LoadFailureNotice message="Could not load the birth date. Retry before entering one." onRetry={refetchBirth} />
      ) : (
        <BirthDateSection
          birthDate={birthDate}
          onUpdate={(newDate) => updateBirth({ birthDate: newDate })}
        />
      )}

      <RefreshFailureNotice what="epigenetic age" show={epigeneticRefreshFailed} onRetry={refetchEpigenetic} />
      {epigeneticFailed ? (
        <LoadFailureNotice message="Could not load epigenetic age. Retry." onRetry={refetchEpigenetic} />
      ) : latestEpigenetic ? (
        <div className="bg-port-card border border-port-border rounded-xl p-6">
          <div className="flex items-center gap-2 mb-4">
            <Dna size={18} className="text-port-accent-2" />
            <h2 className="text-sm font-medium text-gray-400 uppercase tracking-wider">Epigenetic Age</h2>
            <ProvenanceChip
              level="experimental"
              explainer="From a DNA-methylation aging clock — a measured lab result, but one based on methods still maturing toward clinical standard."
              whatWouldChange="Re-testing over time, and the methylation-clock science continuing to validate."
            />
          </div>
          <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
            <div>
              <p className="text-xs text-gray-500 uppercase">Chronological</p>
              <p className="text-2xl font-mono font-bold text-gray-300">{latestEpigenetic.chronologicalAge}</p>
            </div>
            <div>
              <p className="text-xs text-gray-500 uppercase">Biological</p>
              <p className={`text-2xl font-mono font-bold ${
                latestEpigenetic.biologicalAge < latestEpigenetic.chronologicalAge
                  ? 'text-port-success' : 'text-port-error'
              }`}>
                {latestEpigenetic.biologicalAge}
              </p>
            </div>
            <div>
              <p className="text-xs text-gray-500 uppercase">Pace of Aging</p>
              <p className={`text-2xl font-mono font-bold ${
                latestEpigenetic.paceOfAging < 1 ? 'text-port-success' : 'text-port-error'
              }`}>
                {latestEpigenetic.paceOfAging}
              </p>
            </div>
            <div>
              <p className="text-xs text-gray-500 uppercase">Test Date</p>
              <p className="text-lg font-mono text-gray-400">{latestEpigenetic.date}</p>
            </div>
          </div>

          {latestEpigenetic.organScores && (
            <div className="mt-4 pt-4 border-t border-port-border">
              <p className="text-xs text-gray-500 uppercase mb-2">Organ Scores (biological age)</p>
              <div className="grid grid-cols-1 sm:grid-cols-3 md:grid-cols-5 gap-2">
                {Object.entries(latestEpigenetic.organScores).map(([organ, age]) => (
                  <div key={organ} className="flex items-baseline justify-between gap-2 px-2 py-1 rounded bg-port-bg/50">
                    <span className="text-xs text-gray-400 capitalize">{organ}</span>
                    <span className={`text-sm font-mono font-medium ${
                      age < latestEpigenetic.chronologicalAge ? 'text-port-success' : 'text-port-error'
                    }`}>
                      {age}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}

          {epigeneticTests.length > 0 && (
            <div className="mt-4 pt-4 border-t border-port-border">
              <p className="text-xs text-gray-500 uppercase mb-2">History</p>
              <div>
                {epigeneticTests.map((test) => (
                  <CollapsibleListItem
                    key={test.id || test.date}
                    spacing="0.25rem"
                    removing={removingId === test.id}
                    onExited={() => {
                      updateEpigenetic(prev => ({
                        ...prev,
                        tests: (prev?.tests || []).filter(row => row.id !== test.id),
                      }));
                      setRemovingId(null);
                    }}
                  >
                    <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-sm">
                      <span className="text-gray-500 font-mono w-24">{test.date}</span>
                      <span className="text-gray-400">Bio: {test.biologicalAge}</span>
                      <span className="text-gray-400">Pace: {test.paceOfAging}</span>
                      {test.id && (isConfirming(test.id) ? (
                        <ConfirmButtonPair
                          prompt="Delete?"
                          confirmIcon={Trash2}
                          ariaLabel={`Confirm delete epigenetic test ${test.date}`}
                          onConfirm={() => confirmDelete(async () => {
                            const removed = await removeEpigeneticTest(test.id).catch(() => null);
                            if (removed) setRemovingId(test.id);
                          })}
                          onCancel={cancelDelete}
                        />
                      ) : (
                        <button
                          type="button"
                          onClick={() => requestDelete(test.id)}
                          className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center p-1 text-gray-600 hover:text-port-error transition-colors"
                          aria-label={`Delete epigenetic test ${test.date}`}
                        >
                          <Trash2 size={14} />
                        </button>
                      ))}
                    </div>
                  </CollapsibleListItem>
                ))}
              </div>
            </div>
          )}
        </div>
      ) : (
        <div className="bg-port-card border border-port-border rounded-xl p-6">
          <p className="text-gray-500 text-sm mb-3">No epigenetic age data.</p>
          <Link to="/meatspace/settings" className="inline-block border border-port-accent/40 rounded-lg px-3 py-1.5 text-sm text-port-accent hover:bg-port-accent/10 pointer-coarse:min-h-11">Import health data</Link>
        </div>
      )}
    </div>
  );
}
