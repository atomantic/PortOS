import { supportsLtxDiffusionDecoder } from '../../lib/ltxVideoDecoder.js';
import { ServerError } from '../../lib/errorHandler.js';

export function assertVideoDecoderSupported(body, model, mode, backend = 'local') {
  if (body.ltxVideoDecoder == null || body.ltxVideoDecoder === 'conv') return;
  if (body.ltxVideoDecoder === 'diffusion' && backend === 'local'
    && supportsLtxDiffusionDecoder(model, mode, { chaining: body.chunks > 1 })) return;
  throw new ServerError('Diffusion decoding requires a local LTX 2.5 MLX text, image, or Ingredients render without chaining.', {
    status: 400, code: 'VIDEO_DECODER_UNSUPPORTED',
  });
}
