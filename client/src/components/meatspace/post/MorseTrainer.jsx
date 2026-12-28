import { useState, useEffect, useCallback } from 'react';
import { ArrowLeft, Radio } from '../../icons';
import useDrawerTab from '../../../hooks/useDrawerTab';
import {
  submitTrainingEntry,
  getTrainingStats,
  submitMorseRound,
  getMorseProgress,
  updateMorseLevel,
} from '../../../services/apiMeatspace.js';
import { DRILL_DESCRIPTIONS } from './constants';
import { MORSE_MODES as MODES, MORSE_REFERENCE_VIEWS as REFERENCE_VIEWS } from './trainerModes';
import MorseProgressPanel from './MorseProgressPanel';
import { noPointerFocusSurfaceProps } from '../../../lib/a11yKeyboard.js';
import {
  DEFAULT_KOCH_LEVEL,
  TRAINING_MODULE,
  loadPrefs,
  savePrefs,
} from './morse/morseData';
import { useAudioContext, useKeyingDecoder } from './morse/useMorseAudio';
import MorseSettingsPanel from './morse/MorseSettingsPanel';
import MorseReferenceWidget from './morse/MorseReferenceWidget';
import MorseCopyDrill from './morse/MorseCopyDrill';
import MorseSendDrill from './morse/MorseSendDrill';

export { MORSE_TABLE, isNodeOnPath, resultsToItems } from './morse/morseData';
export { KeyPad } from './morse/MorseReferenceWidget';

const REFERENCE_VIEW_IDS = REFERENCE_VIEWS.map((v) => v.id);

function ModeGrid({ onPick }) {
  return (
    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
      {MODES.map((m) => {
        const Icon = m.icon;
        return (
          <button
            key={m.id}
            onClick={() => onPick(m.id)}
            className={`text-left bg-port-card border border-port-border hover:border-port-accent rounded-lg p-4 transition-colors`}
          >
            <div className={`inline-flex items-center justify-center w-9 h-9 rounded-lg ${m.bgColor} mb-3`}>
              <Icon size={18} className={m.color} />
            </div>
            <div className="text-white font-medium">{m.label}</div>
            <div className="text-xs text-gray-400 mt-1">{DRILL_DESCRIPTIONS[`morse-${m.id}`]}</div>
            <div className="text-[11px] text-gray-500 mt-2 font-mono">{m.example}</div>
          </button>
        );
      })}
    </div>
  );
}

// `mode` is the routed `:mode` segment (`/post/morse/:mode`), validated by the
// caller (PostTab) to one of MORSE_MODE_IDS or null — the URL is the single
// source of truth for which drill is open, so there is no local mode state.
export default function MorseTrainer({ mode = null, onSelectMode, onExitMode, onBack, onContinue, onPracticeStart }) {
  const [prefs, setPrefs] = useState(loadPrefs);
  const [morseProgress, setMorseProgress] = useState(null);
  // Whether the authoritative server Koch level has been read (or adopted) this
  // session. Until 'ready', a finished round must not write a level: an advance
  // computed from a stale/default local level would clobber the real server one.
  const [levelState, setLevelState] = useState('loading'); // 'loading' | 'ready' | 'error'
  const [levelRetry, setLevelRetry] = useState(0);
  const [trainingStats, setTrainingStats] = useState(null);
  // Bumped after each round submit so the progress panel refetches its trends /
  // confusion matrix without a manual reload.
  const [progressRefresh, setProgressRefresh] = useState(0);
  const { ensureCtx, claimSession, releaseSession } = useAudioContext();
  const unitMs = 1.2 / prefs.wpm * 1000;
  const keying = useKeyingDecoder({
    unitMs, hz: prefs.hz, ensureCtx, claimSession, releaseSession, enabled: mode === 'send',
  });
  // Head Copy reuses CopyDrill's whole pipeline (Koch pool, round scoring,
  // level unlock) minus the on-screen morse hints and the reference cheat
  // sheet — the only meaningful difference the issue asks for.
  const showReference = mode !== 'head-copy';
  // Reference tab lives in the `?ref=` search param so it's deep-linkable and
  // survives reload/share; a stale value degrades to 'tree'. It's owned here
  // rather than inside ReferenceWidget because it also decides the page layout:
  // the tree needs the full width, the other two views sit in a side column.
  const [refView, setRefView] = useDrawerTab('ref', 'tree', REFERENCE_VIEW_IDS);
  const sideBySideReference = showReference && refView !== 'tree';

  // Hydrate the authoritative Koch level from the server (localStorage is now a
  // write-through cache). One-time adoption: if the server has never had a level
  // and this browser's cached level is beyond the base, push it up (adopt:true —
  // the server ignores it if another device already set a real level).
  useEffect(() => {
    let cancelled = false;
    getMorseProgress(30, { silent: true })
      .then(async (p) => {
        if (cancelled) return;
        if (!p) { setLevelState('error'); return; }
        setMorseProgress(p);
        if (!p.kochLevelSet) {
          const cachedLevel = loadPrefs().kochLevel;
          if (cachedLevel > DEFAULT_KOCH_LEVEL) {
            const res = await updateMorseLevel({ kochLevel: cachedLevel, adopt: true }, { silent: true }).catch(() => null);
            if (cancelled) return;
            if (res?.kochLevel) {
              setPrefs((prev) => { const n = { ...prev, kochLevel: res.kochLevel }; savePrefs(n); return n; });
              setLevelState('ready');
            } else {
              setLevelState('error');
            }
            return;
          }
        }
        if (typeof p.kochLevel === 'number') {
          setPrefs((prev) => { const n = { ...prev, kochLevel: p.kochLevel }; savePrefs(n); return n; });
          setLevelState('ready');
        } else {
          setLevelState('error');
        }
      })
      .catch(() => { if (!cancelled) setLevelState('error'); });
    return () => { cancelled = true; };
  }, [levelRetry]);

  function retryLevelLoad() {
    setLevelState('loading');
    setLevelRetry((n) => n + 1);
  }

  function updatePrefs(patch, { force = false } = {}) {
    setPrefs((prev) => {
      const next = { ...prev, ...patch };
      if (next.effectiveWpm > next.wpm) next.effectiveWpm = next.wpm;
      savePrefs(next);
      // Persist a level change to the server (write-through). Settings ride along
      // so a level advance/reset also syncs the current speed/tone across devices.
      if (patch.kochLevel != null && patch.kochLevel !== prev.kochLevel && (force || levelState === 'ready')) {
        updateMorseLevel(
          { kochLevel: patch.kochLevel, settings: { wpm: next.wpm, farnsworthWpm: next.effectiveWpm, toneHz: next.hz } },
          { silent: true },
        ).catch(() => {});
      }
      return next;
    });
  }

  function resetProgress() {
    updatePrefs({ kochLevel: DEFAULT_KOCH_LEVEL, bestAccuracy: 0 }, { force: true });
  }

  // Persist per-item sent→guessed results for trends + confusion analysis.
  // Completion actions await this promise and retry it if the first write fails.
  const submitRound = useCallback((round) => {
    return submitMorseRound(round)
      .then(() => {
        setProgressRefresh((n) => n + 1);
        return getMorseProgress(30, { silent: true }).then(setMorseProgress);
      });
  }, []);

  // Fetches the training log's 30-day view and reduces it to what this trainer
  // shows: overall training streak (shared across every POST training-mode
  // drill, not Morse-exclusive) plus a Morse-only practice count/accuracy.
  // byDrill only reports a per-drill-type accuracy%, not raw correct/question
  // counts, so morseAccuracy is a session-count-weighted average across the
  // morse-copy/morse-head-copy/morse-send buckets — not a true question-level average.
  const refreshTrainingStats = useCallback(() => {
    getTrainingStats(30, { silent: true })
      .then((stats) => {
        const morseEntries = Object.entries(stats?.byDrill || {}).filter(([key]) => key.startsWith(`${TRAINING_MODULE}:`));
        const morseSessions = morseEntries.reduce((sum, [, d]) => sum + (d.practiceCount || 0), 0);
        const weightedAccuracySum = morseEntries.reduce((sum, [, d]) => sum + (d.accuracy || 0) * (d.practiceCount || 0), 0);
        const morseAccuracy = morseSessions > 0 ? Math.round(weightedAccuracySum / morseSessions) : null;
        setTrainingStats({ currentStreak: stats?.currentStreak ?? 0, morseSessions, morseAccuracy });
      })
      .catch(() => {});
  }, []);

  useEffect(() => { refreshTrainingStats(); }, [refreshTrainingStats]);

  // Completion actions await the training-log write and retry it if needed.
  const logTraining = useCallback((patch) => {
    return submitTrainingEntry({ module: TRAINING_MODULE, ...patch })
      .then(() => refreshTrainingStats());
  }, [refreshTrainingStats]);

  return (
    <div className="space-y-6">
      <div className="flex items-center gap-3">
        <button
          onClick={onBack}
          className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center p-1.5 text-gray-400 hover:text-white bg-port-card border border-port-border rounded-lg transition-colors"
          aria-label="Back"
        >
          <ArrowLeft size={16} />
        </button>
        <Radio size={24} className="text-port-accent" />
        <div>
          <h2 className="text-xl font-bold text-white">Morse Trainer</h2>
          <p className="text-sm text-gray-400">Listen, type, and key your way through CW</p>
        </div>
      </div>

      {/* In send mode the keyer owns the spacebar across BOTH columns — the
          drill on the left and the practice key / reference tabs on the right —
          so the guard belongs on the grid that holds them, not on either one.
          Off send mode nothing owns Space and this is inert. */}
      <div
        className={`grid grid-cols-1 ${sideBySideReference ? 'xl:grid-cols-[minmax(0,1fr)_24rem]' : ''} gap-6`}
        {...(mode === 'send' ? noPointerFocusSurfaceProps : null)}
      >
        <div className="space-y-6 min-w-0 max-w-2xl">
          <MorseSettingsPanel prefs={prefs} updatePrefs={updatePrefs} onResetProgress={resetProgress} trainingStats={trainingStats} progress={morseProgress} levelState={levelState} onRetryLevel={retryLevelLoad} />
          {!mode && <ModeGrid onPick={onSelectMode} />}
          {mode === 'copy' && (
            <MorseCopyDrill prefs={prefs} progress={morseProgress} updatePrefs={updatePrefs} ensureCtx={ensureCtx} claimSession={claimSession} releaseSession={releaseSession} onExit={onExitMode} onContinue={onContinue} onSessionComplete={logTraining} onRoundSubmit={submitRound} onPracticeStart={onPracticeStart} />
          )}
          {mode === 'head-copy' && (
            <MorseCopyDrill prefs={prefs} progress={morseProgress} updatePrefs={updatePrefs} ensureCtx={ensureCtx} claimSession={claimSession} releaseSession={releaseSession} onExit={onExitMode} onContinue={onContinue} onSessionComplete={logTraining} onRoundSubmit={submitRound} onPracticeStart={onPracticeStart} headCopy />
          )}
          {mode === 'send' && (
            <MorseSendDrill keying={keying} prefs={prefs} progress={morseProgress} onExit={onExitMode} onContinue={onContinue} onSessionComplete={logTraining} onRoundSubmit={submitRound} onPracticeStart={onPracticeStart} />
          )}
          {!mode && <MorseProgressPanel refreshKey={progressRefresh} />}
        </div>
        {showReference && <MorseReferenceWidget keying={keying} mode={mode} view={refView} setView={setRefView} />}
      </div>
    </div>
  );
}
