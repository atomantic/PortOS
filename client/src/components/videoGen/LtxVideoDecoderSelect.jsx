import { FormField } from '../ui/FormField';
import { RenderOptionSelect } from '../media/RenderOnSelect.jsx';

export default function LtxVideoDecoderSelect({ id, value = 'conv', onChange, disabled, expanded = false }) {
  const choices = <>
    <option value="conv">Standard (default)</option>
    <option value="diffusion">Diffusion (slower)</option>
  </>;
  if (expanded) {
    return (
      <FormField label="Video decoder" className="min-w-0"
        hint={disabled ? 'Change after the current render ends.' : 'Diffusion may improve decoded detail, but takes longer; motion and prompt conditioning stay the same.'}>
        <select id={id} value={value} onChange={(e) => onChange(e.target.value)} disabled={disabled}
          className="w-full min-w-0 rounded-lg border border-port-border bg-port-bg px-2 py-2 text-sm text-port-text disabled:opacity-50">
          {choices}
        </select>
      </FormField>
    );
  }
  return (
    <RenderOptionSelect id={id} label="Video decoder" value={value} onChange={onChange} disabled={disabled}
      title="Experimental diffusion decoding spends more time decoding detail. It does not change the prompt, reference inputs, or generated motion.">
      {choices}
    </RenderOptionSelect>
  );
}
