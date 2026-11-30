export default function LtxVideoDecoderSelect({ id, value = 'conv', onChange, disabled }) {
  return (
    <label htmlFor={id} className="inline-flex items-center gap-2 text-xs text-port-text-muted">
      Video decoder
      <select id={id} value={value} onChange={(event) => onChange(event.target.value)} disabled={disabled}
        title="Diffusion spends more time decoding detail. It does not change the prompt, reference inputs, or generated motion."
        className="rounded border border-port-border bg-port-bg px-2 py-1 text-sm text-port-text">
        <option value="conv">Standard (default)</option>
        <option value="diffusion">Diffusion (experimental, slower)</option>
      </select>
    </label>
  );
}
