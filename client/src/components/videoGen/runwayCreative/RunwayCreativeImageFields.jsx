import FormAlert from '../../ui/FormAlert';
import { RUNWAY_CREATIVE_FIELD as field } from './runwayCreativeConstants.js';

export default function RunwayCreativeImageFields({
  choice, ratios, sentRatio, setRatio, stillLimits, sentStills, tooFewStills,
  stillError, moveStill, removeStill, chooseStill,
}) {
  return (
    <>
      {ratios.length > 0 ? (
        <label className="space-y-1" htmlFor="runway-creative-ratio">Aspect ratio
          <select id="runway-creative-ratio" className={field} value={sentRatio} onChange={(event) => setRatio(event.target.value)}>
            <option value="">Model default</option>
            {ratios.map(value => <option key={value} value={value}>{value}</option>)}
          </select>
        </label>
      ) : <p className="text-sm text-port-text-muted">{choice.label} does not advertise an aspect ratio setting. Runway uses its default framing.</p>}
      {stillLimits ? (
        <fieldset
          className="space-y-2"
          aria-describedby={[tooFewStills && 'runway-too-few-stills', stillError && 'runway-still-error'].filter(Boolean).join(' ') || undefined}
        >
          <legend>Gallery references (optional, in order)</legend>
          {sentStills.length > 0 && (
            <ol className="space-y-2">
              {sentStills.map((still, index) => (
                <li key={still.filename} className="flex flex-wrap items-center gap-2">
                  <span className="text-sm text-port-text-muted">{index + 1}.</span>
                  {still.thumbnailUrl && <img src={still.thumbnailUrl} alt="" className="h-10 w-10 rounded object-cover" />}
                  <span className="min-w-0 flex-1 truncate text-sm">{still.filename}</span>
                  <button type="button" className="port-btn port-btn-secondary" disabled={index === 0} onClick={() => moveStill(index, -1)}>Move {still.filename} up</button>
                  <button type="button" className="port-btn port-btn-secondary" disabled={index === sentStills.length - 1} onClick={() => moveStill(index, 1)}>Move {still.filename} down</button>
                  <button type="button" className="port-btn port-btn-secondary" onClick={() => removeStill(index)}>Remove {still.filename}</button>
                </li>
              ))}
            </ol>
          )}
          <button type="button" className="port-btn port-btn-secondary" disabled={sentStills.length >= stillLimits.max} onClick={chooseStill}>Add gallery still</button>
          <p className="text-sm text-port-text-muted">Use up to {stillLimits.max} PNG, JPEG or WebP stills, such as a previz capture or a cast sheet. PortOS uploads each one to your Runway workspace before generating.</p>
          {tooFewStills && <FormAlert as="p" id="runway-too-few-stills" className="text-sm text-port-error">{choice.label} needs at least {stillLimits.min} references, or none.</FormAlert>}
          <FormAlert as="p" id="runway-still-error" className="text-sm text-port-error">{stillError}</FormAlert>
        </fieldset>
      ) : <p className="text-sm text-port-text-muted">{choice.label} does not accept gallery references here. It generates from the prompt only.</p>}
    </>
  );
}
