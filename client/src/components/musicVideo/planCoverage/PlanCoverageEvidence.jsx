import { useId, useState } from 'react';
import useMounted from '../../../hooks/useMounted.js';
import { coverageContactSheet, transcribeCoverageTake } from '../../../services/apiPlanCoverage.js';

const smallButton = 'port-btn port-btn-secondary min-h-[44px] px-2 py-1 text-xs pointer-fine:sm:min-h-0';
const overlaps = (item, range) => item.endSec == null || (item.endSec > range.startSec && item.startSec < range.endSec);

/**
 * Take evidence for Plan coverage (#25122), run only when the director clicks: a timecoded contact sheet
 * whose tiles set the observed mark's time, and (`transcribe`) local Whisper word timings for a take
 * with no current Dialogue track. `media` items are `{ id, label, filename, syncSec, startSec?, endSec? }`.
 */
export default function PlanCoverageEvidence({ media, range, transcribe = false, disabled = false, onMarkAt, onTranscript }) {
  const inRange = media.filter((item) => overlaps(item, range));
  const [takeId, setTakeId] = useState('');
  const [sheet, setSheet] = useState(null);
  const [heard, setHeard] = useState({});
  const [busy, setBusy] = useState(null);
  const [error, setError] = useState(null);
  const active = useMounted();
  const id = useId();
  const take = inRange.find((item) => item.id === takeId) || inRange[0] || null;

  const run = async (kind, send) => {
    setBusy(kind);
    setError(null);
    const reply = await send().catch((err) => { if (active.current) setError(err.message); return null; });
    if (active.current) setBusy(null);
    return active.current ? reply : null;
  };
  const openSheet = async () => {
    const reply = await run('sheet', () => coverageContactSheet({ filename: take.filename, syncSec: take.syncSec }, { silent: true }));
    if (reply) setSheet({ takeId: take.id, ...reply });
  };
  const listen = async () => {
    const reply = await run('transcribe', () => transcribeCoverageTake({ filename: take.filename, syncSec: take.syncSec, window: range }, { silent: true }));
    if (!reply) return;
    setHeard((prev) => ({ ...prev, [take.id]: reply.words.length }));
    onTranscript(take.id, reply.words);
  };

  if (!take) return null;
  return (
    <section aria-label="Take evidence" className="space-y-2 text-xs">
      <div className="flex flex-wrap items-end gap-2">
        <label htmlFor={id} className="flex flex-col">Take
          <select id={id} className="min-h-[44px] rounded border border-port-border bg-port-bg px-2 py-1 text-sm pointer-fine:sm:min-h-0" value={take.id}
            disabled={disabled || Boolean(busy)} onChange={(e) => setTakeId(e.target.value)}>
            {inRange.map((item) => <option key={item.id} value={item.id}>{item.label}</option>)}
          </select>
        </label>
        <button type="button" className={smallButton} disabled={disabled || Boolean(busy)} onClick={openSheet}>Contact sheet</button>
        {transcribe && (
          <button type="button" className={smallButton} disabled={disabled || Boolean(busy)} onClick={listen}
            title="Runs this install's local Whisper server on the take; nothing is saved">Transcribe take (local Whisper)</button>
        )}
      </div>
      {busy && <p role="status">{busy === 'sheet' ? 'Sampling the take…' : 'Transcribing the take…'}</p>}
      {error && <p role="alert" className="text-port-error">{error}</p>}
      {Object.keys(heard).length > 0 && (
        <p>Observed words from transcription: {Object.entries(heard).map(([key, count]) => `${media.find((item) => item.id === key)?.label || key} ${count}`).join(', ')}. Plan coverage again to use them.</p>
      )}
      {sheet && (
        <figure className="space-y-1">
          <div className="relative max-w-full">
            <img src={sheet.sheetUrl} alt={`Contact sheet of ${media.find((item) => item.id === sheet.takeId)?.label || 'the take'}`} className="block w-full" />
            <ol aria-label="Contact sheet tiles" className="absolute inset-0 grid" style={{ gridTemplateColumns: `repeat(${sheet.columns}, 1fr)`, gridTemplateRows: `repeat(${sheet.rows}, 1fr)` }}>
              {sheet.tiles.map((tile) => (
                <li key={tile.index} className="min-h-0">
                  <button type="button" className="h-full w-full hover:outline hover:outline-2 hover:outline-port-accent" disabled={disabled}
                    aria-label={`Mark at ${tile.timelineSec}s`} onClick={() => onMarkAt(tile.timelineSec)} />
                </li>
              ))}
            </ol>
          </div>
          <figcaption className="text-port-text-muted">
            Pick a tile to set the mark's time, then choose glance, held reaction or action above.
            {sheet.cuts?.length ? ` Hard cuts in the take: ${sheet.cuts.map((sec) => `${sec}s`).join(', ')}.` : ''}
          </figcaption>
        </figure>
      )}
    </section>
  );
}
