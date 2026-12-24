import { useState, useEffect, useCallback } from 'react';
import { Telescope, RefreshCw, Music, Tv, Clock, AlertTriangle, CheckCircle } from '../icons';
import { getTwinEvidence, recomputeTwinEvidence } from '../../services/apiDigitalTwin.js';
import toast from '../ui/Toast';
import ListLoadError from '../ui/ListLoadError';
import BrailleSpinner from '../BrailleSpinner';
import { formatHourOfDay } from '../../lib/formatters';

// Divergence badge: divergence is SIGNAL, not error — stated and observed
// chronotypes differing is a legitimate insight, so we frame it neutrally.
function DivergenceBadge({ comparison }) {
  if (!comparison || comparison.divergence === 'unknown') return null;
  const { divergence, statedType, observedType } = comparison;
  if (divergence === 'none') {
    return (
      <span className="inline-flex items-center gap-1.5 text-xs px-2 py-0.5 rounded bg-port-success/15 text-port-success border border-port-success/30">
        <CheckCircle size={12} /> Stated &amp; observed agree ({statedType})
      </span>
    );
  }
  const tone = divergence === 'strong'
    ? 'bg-port-warning/15 text-port-warning border-port-warning/30'
    : 'bg-port-accent/15 text-port-accent border-port-accent/30';
  return (
    <span className={`inline-flex items-center gap-1.5 text-xs px-2 py-0.5 rounded border ${tone}`}>
      <AlertTriangle size={12} /> Stated {statedType} vs observed {observedType} — {divergence} divergence
    </span>
  );
}

function TopList({ title, items }) {
  if (!Array.isArray(items) || items.length === 0) return null;
  return (
    <div>
      <div className="text-xs uppercase tracking-wider text-gray-500 mb-1">{title}</div>
      <div className="flex flex-wrap gap-1.5">
        {items.map((x) => (
          <span key={x.name} className="text-xs px-2 py-0.5 rounded-full bg-port-bg border border-port-border text-gray-300">
            {x.name} <span className="text-gray-500">×{x.count}</span>
          </span>
        ))}
      </div>
    </div>
  );
}

function fmtNovelty(nv) {
  if (!nv || nv.noveltyRatio == null) return null;
  return `${Math.round(nv.noveltyRatio * 100)}% novel · ${nv.distinct}/${nv.total} distinct`;
}

// A tiny CSS-only 24-bar histogram so chronotype timing reads at a glance
// (mobile-friendly, no chart lib). Bars scale to the busiest hour.
function HourBars({ histogram }) {
  if (!Array.isArray(histogram) || histogram.length === 0) return null;
  const max = Math.max(1, ...histogram.map((s) => s.total || 0));
  return (
    <div className="flex items-end gap-[2px] h-16" aria-hidden="true">
      {histogram.map((s) => (
        <div
          key={s.hour}
          title={`${formatHourOfDay(s.hour, { style: 'lower' })}: ${s.total} event(s)`}
          className="flex-1 bg-port-accent-2/60 rounded-t"
          style={{ height: `${Math.max(3, ((s.total || 0) / max) * 100)}%` }}
        />
      ))}
    </div>
  );
}

/**
 * Observed-behavior evidence for the taste profile (Phase 7, #2156). Surfaces
 * the LLM-free rollups (top artists/genres/channels/topics + novelty) and the
 * stated-vs-observed chronotype divergence, with an LLM-free "Recompute".
 */
export default function ObservedTasteEvidence() {
  const [evidence, setEvidence] = useState(null);
  const [loading, setLoading] = useState(true);
  const [recomputing, setRecomputing] = useState(false);
  const [loadError, setLoadError] = useState(null);
  const load = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    const ev = await getTwinEvidence({ silent: true }).catch((err) => { setLoadError(err); return null; });
    if (ev) setEvidence(ev);
    setLoading(false);
  }, []);

  useEffect(() => { load(); }, [load]);

  const handleRecompute = async () => {
    setRecomputing(true);
    const res = await recomputeTwinEvidence().catch(() => null);
    setRecomputing(false);
    if (!res) return;
    setEvidence(res.evidence);
    setLoadError(null);
    toast('Observed evidence recomputed', { icon: '🧭' });
  };

  if (loading) {
    return (
      <div className="bg-port-card rounded-lg border border-port-border p-6 flex items-center justify-center h-24">
        <BrailleSpinner text="Loading evidence" />
      </div>
    );
  }

  const taste = evidence?.taste;
  const chronotype = evidence?.chronotype;
  const month = taste?.windows?.month;
  const week = taste?.windows?.week;
  const hasEvidence = Boolean(taste || chronotype);

  return (
    <div className="bg-port-card rounded-lg border border-port-border p-4 sm:p-6 space-y-4">
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
        <div className="flex items-center gap-3">
          <Telescope className="w-5 h-5 text-port-accent-2 shrink-0" />
          <div>
            <h2 className="text-base font-semibold text-white">Observed from your behavior</h2>
            <p className="text-xs text-gray-500">
              Counts of what you listen to and watch, and when you are active. They never change your answers.
            </p>
          </div>
        </div>
        <button
          onClick={handleRecompute}
          disabled={recomputing}
          className="flex items-center justify-center gap-2 px-3 py-2 min-h-[40px] text-sm bg-port-bg border border-port-border rounded-lg text-gray-300 hover:text-white hover:border-port-accent/50 disabled:opacity-50"
        >
          {recomputing ? <BrailleSpinner /> : <RefreshCw size={15} />}
          Recompute
        </button>
      </div>

      {loadError && (
        <ListLoadError what="observed evidence" error={loadError} onRetry={load} />
      )}

      {!hasEvidence && !loadError && (
        <div className="text-sm text-gray-400 bg-port-bg border border-port-border rounded-lg p-4">
          No observed evidence yet. Once you&apos;ve synced Spotify / YouTube history (or logged activity), hit
          {' '}<span className="text-gray-300">Recompute</span> to build your evidence profile.
        </div>
      )}

      {/* Media taste rollups */}
      {(month?.listen?.total > 0 || month?.watch?.total > 0) && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
          <div className="bg-port-bg rounded-lg border border-port-border p-4 space-y-3">
            <div className="flex items-center gap-2 text-sm text-white">
              <Music size={15} className="text-green-400" /> Listening
              <span className="text-gray-500 text-xs">
                {week?.listen?.total || 0}/wk · {month?.listen?.total || 0}/mo
              </span>
            </div>
            <TopList title="Top artists (30d)" items={month?.listen?.topArtists} />
            <TopList title="Top genres (30d)" items={month?.listen?.topGenres} />
            {fmtNovelty(month?.listen?.novelty) && (
              <div className="text-xs text-gray-500">{fmtNovelty(month.listen.novelty)}</div>
            )}
          </div>
          <div className="bg-port-bg rounded-lg border border-port-border p-4 space-y-3">
            <div className="flex items-center gap-2 text-sm text-white">
              <Tv size={15} className="text-red-400" /> Watching
              <span className="text-gray-500 text-xs">
                {week?.watch?.total || 0}/wk · {month?.watch?.total || 0}/mo
              </span>
            </div>
            <TopList title="Top channels (30d)" items={month?.watch?.topChannels} />
            <TopList title="Top topics (30d)" items={month?.watch?.topTopics} />
            {fmtNovelty(month?.watch?.novelty) && (
              <div className="text-xs text-gray-500">{fmtNovelty(month.watch.novelty)}</div>
            )}
          </div>
        </div>
      )}

      {/* Chronotype: stated vs observed */}
      {chronotype && (
        <div className="bg-port-bg rounded-lg border border-port-border p-4 space-y-3">
          <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2">
            <div className="flex items-center gap-2 text-sm text-white">
              <Clock size={15} className="text-port-accent-2" /> Daily rhythm (observed chronotype)
            </div>
            <DivergenceBadge comparison={evidence?.chronotypeComparison} />
          </div>
          <HourBars histogram={chronotype.histogram} />
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-xs text-gray-400">
            <div>Observed: <span className="text-white">{chronotype.observedType || '—'}</span></div>
            <div>Peak messages: <span className="text-white">{formatHourOfDay(chronotype.peakHours?.messages, { style: 'lower' })}</span></div>
            <div>Peak media: <span className="text-white">{formatHourOfDay(chronotype.peakHours?.media, { style: 'lower' })}</span></div>
            <div>Peak overall: <span className="text-white">{formatHourOfDay(chronotype.peakHours?.overall, { style: 'lower' })}</span></div>
          </div>
          {evidence?.statedChronotype?.type && (
            <div className="text-xs text-gray-500">
              Stated (genome/behavioral): <span className="text-gray-300">{evidence.statedChronotype.type}</span>
              {evidence.statedChronotype.confidence != null && ` (${Math.round(evidence.statedChronotype.confidence * 100)}% confidence)`}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
