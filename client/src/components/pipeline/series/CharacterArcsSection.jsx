import { useEffect, useState } from 'react';
import { Plus, Trash2 } from '../../icons';
import ListLoadError from '../../ui/ListLoadError';
import { getUniverse } from '../../../services/apiUniverseBuilder.js';
import CharacterEvolutionLens from '../../character/CharacterEvolutionLens';
import { EVOLUTION_STAGES, isDeclaredEvolution } from '../../../lib/characterEvolution.js';
import { CHARACTER_ARC_LIMITS, TRANSITION_KINDS, TRANSITION_KIND_LABELS } from '../../../../../server/lib/seriesCharacterArc.js';

// Per-character story arcs (#1293). Authored want/need, start → end state, and
// explicit transition beats, edited into local series state via patchSeries and
// persisted on Save (characterArcs is in ARC_FLUSH_FIELDS). The server sanitizer
// drops empty arcs/beats and dedupes by character identity, so the editor stays
// permissive — a freshly-added blank arc simply doesn't persist until named. The
// arc.transitions editorial check reconciles its detected change moments against
// what's authored here and flags characters with no transition scenes (flat arcs).
//
// Every input is capped at the server's CHARACTER_ARC_LIMITS, the table the PATCH
// route enforces with Zod. Not cosmetic: Save re-sends the whole arc list, so one
// over-long field rejects the ENTIRE series PATCH — name, logline, premise, style
// guide and all — and without a `maxLength` the field that bricks every
// subsequent save is invisible in the UI.
export default function CharacterArcsSection({ series, patchSeries }) {
  const { universeId } = series;
  const [castRead, setCastRead] = useState(null);
  const [castAttempt, setCastAttempt] = useState(0);
  useEffect(() => {
    if (!universeId) return;
    let active = true;
    getUniverse(universeId, { silent: true })
      .then((universe) => {
        if (active) setCastRead({ universeId, cast: universe.characters || [] });
      })
      .catch((error) => {
        if (active) setCastRead({ universeId, error });
      });
    return () => { active = false; };
  }, [universeId, castAttempt]);
  // Match the linked ID before displaying a result, including the render
  // between a link change and its new effect. Arc editing stays mounted.
  const currentRead = castRead?.universeId === universeId ? castRead : null;
  const cast = currentRead?.cast || [];
  const retryCast = () => {
    setCastRead(null);
    setCastAttempt((attempt) => attempt + 1);
  };
  const arcs = Array.isArray(series.characterArcs) ? series.characterArcs : [];
  const setArcs = (next) => patchSeries({ characterArcs: next });
  const setArc = (i, patch) => setArcs(arcs.map((a, idx) => (idx === i ? { ...a, ...patch } : a)));
  const addArc = () => setArcs([...arcs, { characterName: '', want: '', need: '', startState: '', endState: '', transitions: [] }]);
  const removeArc = (i) => setArcs(arcs.filter((_, idx) => idx !== i));

  const setTransitions = (i, next) => setArc(i, { transitions: next });
  const addTransition = (i) => {
    const cur = Array.isArray(arcs[i]?.transitions) ? arcs[i].transitions : [];
    setTransitions(i, [...cur, { kind: 'decision', label: '', atIssue: null }]);
  };
  const setTransition = (i, j, patch) => {
    const cur = Array.isArray(arcs[i]?.transitions) ? arcs[i].transitions : [];
    setTransitions(i, cur.map((t, idx) => (idx === j ? { ...t, ...patch } : t)));
  };
  const removeTransition = (i, j) => {
    const cur = Array.isArray(arcs[i]?.transitions) ? arcs[i].transitions : [];
    setTransitions(i, cur.filter((_, idx) => idx !== j));
  };

  const inputCls = 'w-full px-2 py-1.5 bg-port-bg border border-port-border rounded text-white text-sm';

  return (
    <div className="block">
      <div className="flex items-center justify-between mb-1">
        <h3 className="text-xs uppercase tracking-wider text-gray-500">Character arcs</h3>
        <button
          type="button"
          onClick={addArc}
          className="flex items-center gap-1 text-[11px] text-port-accent hover:text-port-accent/80"
        >
          <Plus size={12} /> Add arc
        </button>
      </div>
      <p className="text-[11px] text-gray-500 mb-3 -mt-1">
        Each cast member&apos;s want / need, start → end transformation, and the transition beats
        where they actually change. The editorial &ldquo;Character-arc transitions&rdquo; check reconciles
        these against the manuscript and flags characters with no change scenes.
      </p>

      {currentRead?.error && <ListLoadError what="the linked universe cast" error={currentRead.error} onRetry={retryCast} className="mb-2" />}
      {arcs.length === 0 && (
        <p className="text-[11px] text-gray-600 italic mb-2">No character arcs yet.</p>
      )}

      <div className="space-y-3">
        {arcs.map((arc, i) => {
          const transitions = Array.isArray(arc.transitions) ? arc.transitions : [];
          return (
            <div key={i} className="border border-port-border rounded p-2 bg-port-bg/40">
              <div className="flex items-center gap-2 mb-2">
                <input
                  aria-label="Character name"
                  value={arc.characterName || ''}
                  onChange={(e) => setArc(i, { characterName: e.target.value })}
                  placeholder="Character name"
                  maxLength={CHARACTER_ARC_LIMITS.CHARACTER_NAME_MAX}
                  className={`${inputCls} font-medium`}
                />
                <button
                  type="button"
                  onClick={() => removeArc(i)}
                  className="port-hit-target-24 inline-flex items-center justify-center pointer-coarse:min-w-11 pointer-coarse:min-h-11 text-gray-500 hover:text-port-error shrink-0"
                  title="Remove this character arc" aria-label="Remove this character arc"
                >
                  <Trash2 size={14} />
                </button>
              </div>
              <div className="grid grid-cols-2 gap-2">
                <input aria-label="Want" value={arc.want || ''} onChange={(e) => setArc(i, { want: e.target.value })} placeholder="Wants (external goal)" maxLength={CHARACTER_ARC_LIMITS.WANT_MAX} className={inputCls} />
                <input aria-label="Need" value={arc.need || ''} onChange={(e) => setArc(i, { need: e.target.value })} placeholder="Needs (internal lesson)" maxLength={CHARACTER_ARC_LIMITS.NEED_MAX} className={inputCls} />
                <input aria-label="Start state" value={arc.startState || ''} onChange={(e) => setArc(i, { startState: e.target.value })} placeholder="Starts as…" maxLength={CHARACTER_ARC_LIMITS.START_STATE_MAX} className={inputCls} />
                <input aria-label="End state" value={arc.endState || ''} onChange={(e) => setArc(i, { endState: e.target.value })} placeholder="Ends as…" maxLength={CHARACTER_ARC_LIMITS.END_STATE_MAX} className={inputCls} />
              </div>

              <div className="mt-2">
                <div className="flex items-center justify-between mb-1">
                  <span className="text-[10px] uppercase tracking-wider text-gray-600">Transitions</span>
                  <button
                    type="button"
                    onClick={() => addTransition(i)}
                    className="flex items-center gap-1 text-[11px] text-port-accent hover:text-port-accent/80"
                  >
                    <Plus size={11} /> Add beat
                  </button>
                </div>
                <div className="space-y-1.5">
                  {transitions.map((t, j) => (
                    <div key={j} className="flex items-center gap-1.5">
                      <select
                        aria-label="Transition kind"
                        value={t.kind || 'decision'}
                        onChange={(e) => setTransition(i, j, { kind: e.target.value })}
                        className="px-1.5 py-1 bg-port-bg border border-port-border rounded text-white text-xs shrink-0"
                      >
                        {TRANSITION_KINDS.map((kind) => <option key={kind} value={kind}>{TRANSITION_KIND_LABELS[kind]}</option>)}
                      </select>
                      <input
                        aria-label="Transition label"
                        value={t.label || ''}
                        onChange={(e) => setTransition(i, j, { label: e.target.value })}
                        placeholder="What changes"
                        maxLength={CHARACTER_ARC_LIMITS.TRANSITION_LABEL_MAX}
                        className="flex-1 px-2 py-1 bg-port-bg border border-port-border rounded text-white text-xs"
                      />
                      <input
                        aria-label="At issue"
                        type="number"
                        min={0}
                        max={CHARACTER_ARC_LIMITS.ISSUE_MAX}
                        value={Number.isFinite(t.atIssue) ? t.atIssue : ''}
                        onChange={(e) => {
                          const n = parseInt(e.target.value, 10);
                          // Clamp rather than lean on the `max` attribute — on a
                          // number input `max` only fails constraint validation
                          // on form submit, it does NOT stop typing or pasting a
                          // larger value. This section has no <form>, so an
                          // unclamped 99999 would sail through to the PATCH and
                          // fail the ISSUE_MAX Zod cap, taking the whole series
                          // save down with it.
                          const clamped = Math.min(Math.max(n, 0), CHARACTER_ARC_LIMITS.ISSUE_MAX);
                          setTransition(i, j, { atIssue: Number.isFinite(n) ? clamped : null });
                        }}
                        placeholder="#"
                        className="w-14 px-1.5 py-1 bg-port-bg border border-port-border rounded text-white text-xs"
                      />
                      <button
                        type="button"
                        onClick={() => removeTransition(i, j)}
                        className="port-hit-target-24 inline-flex items-center justify-center pointer-coarse:min-w-11 pointer-coarse:min-h-11 text-gray-500 hover:text-port-error shrink-0"
                        title="Remove this transition" aria-label="Remove this transition"
                      >
                        <Trash2 size={12} />
                      </button>
                    </div>
                  ))}
                </div>
              </div>

              <details className="mt-2">
                <summary className="min-h-[32px] cursor-pointer text-[10px] uppercase tracking-wider text-gray-600">
                  Evolution lens
                  <span className="ml-2 normal-case tracking-normal text-[11px] text-gray-500">
                    {isDeclaredEvolution(arc.evolution) ? arc.evolution.outcome : 'not declared'}
                    {' · '}{arc.evolution?.stages?.length || 0}/{EVOLUTION_STAGES.length} stages
                  </span>
                </summary>
                <div className="pt-2">
                  <CharacterEvolutionLens
                    idPrefix={`arc-${i}`}
                    host="pipelineSeries"
                    evolution={arc.evolution || null}
                    anchors={{
                      transitions: transitions
                        .filter((t) => t.id)
                        .map((t) => ({ id: t.id, label: t.label || t.kind || t.id })),
                    }}
                    psychology={cast.find((c) => c.id === arc.characterId)?.psychology}
                    onChange={(evolution) => setArc(i, { evolution })}
                  />
                </div>
              </details>
            </div>
          );
        })}
      </div>
    </div>
  );
}
