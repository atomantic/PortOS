import { RenderOptionSelect } from '../media/RenderOnSelect.jsx';

export default function LtxVideoDecoderSelect({ id, value = 'conv', onChange, disabled }) {
  return (
    <RenderOptionSelect id={id} label="Video decoder" value={value} onChange={onChange} disabled={disabled}
      title="Experimental diffusion decoding spends more time decoding detail. It does not change the prompt, reference inputs, or generated motion.">
      <option value="conv">Standard (default)</option>
      <option value="diffusion">Diffusion (slower)</option>
    </RenderOptionSelect>
  );
}
