import { Wand2 } from '../icons';
import AutoSizeTextarea from '../ui/AutoSizeTextarea.jsx';

/**
 * "Change this picture in words": the instruction, the choice to send the shot's references and what the
 * edit does. The host owns the state, the request and its preview. `which` names the picture in labels,
 * `id(suffix)` gives control ids, `children` sit above the instruction and `extra` below the reference choice.
 */
export default function RefineForm({
  which, id, instruction, onInstructionChange, inputRef, includeReferences, onIncludeReferencesChange,
  referencesNote, disabled = false, onSubmit, submitClassName, note = 'Creates a new take. The frame in use stays selected.',
  children, extra,
}) {
  const submit = (e) => {
    e.preventDefault();
    if (!instruction.trim() || disabled) return;
    onSubmit();
  };
  return (
    <form onSubmit={submit} className="min-w-0 space-y-2 rounded border border-port-border p-2">
      {children}
      <p className="text-xs text-port-text-muted">{note}</p>
      <div className="flex min-w-0 gap-2">
        <label htmlFor={id(`${which}-refine`)} className="sr-only">{`What to change in the ${which} frame`}</label>
        <AutoSizeTextarea ref={inputRef} id={id(`${which}-refine`)} rows={2} value={instruction} onChange={(e) => onInstructionChange(e.target.value)}
          placeholder="What to change, e.g. remove the hand"
          className="min-w-0 flex-1 bg-port-bg border border-port-border rounded px-2 py-1.5 text-base sm:text-sm" />
        <button type="submit" disabled={!instruction.trim() || disabled} className={submitClassName}
          aria-label={`Render refined ${which} frame`}>
          <Wand2 size={14} /> Render
        </button>
      </div>
      <label htmlFor={id(`${which}-refine-references`)} className="flex items-center gap-2 text-xs min-h-[44px] pointer-fine:sm:min-h-0">
        <input id={id(`${which}-refine-references`)} type="checkbox" checked={includeReferences} onChange={(e) => onIncludeReferencesChange(e.target.checked)} />
        Include shot reference images
      </label>
      <p className="text-xs text-port-text-muted">{referencesNote}</p>
      {extra}
    </form>
  );
}
