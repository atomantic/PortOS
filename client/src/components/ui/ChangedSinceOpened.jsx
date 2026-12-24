// Says that a file changed after it was opened, and offers the newer version or a save over it.
export default function ChangedSinceOpened({ name, onLoadNewer, onSaveMine, disabled = false, className = '' }) {
  return (
    <div role="alert" className={`flex flex-wrap items-center gap-2 border-port-warning/40 bg-port-warning/10 px-3 py-2 text-sm text-port-warning ${className}`.trim()}>
      <span className="min-w-0 flex-1 basis-56">
        {name} changed after you opened it, so nothing was saved. Your text is still here.
      </span>
      <button type="button" onClick={onLoadNewer} disabled={disabled} className="port-btn port-btn-secondary min-h-[40px] pointer-coarse:min-h-11">Load the newer version</button>
      <button type="button" onClick={onSaveMine} disabled={disabled} className="port-btn port-btn-tint min-h-[40px] pointer-coarse:min-h-11">Save mine anyway</button>
    </div>
  );
}
