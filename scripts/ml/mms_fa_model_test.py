"""Differential and checkpoint-format tests for the owned MMS_FA encoder."""
import unittest

from mms_fa_model import MODEL_PARAMS, mms_fa_logits, prepare_mms_fa

try:
    import torch
except ImportError:
    torch = None
    print('Skipping MMS_FA model tests: torch is unavailable.')

PARAMS = {
    **MODEL_PARAMS,
    'extractor_conv_layer_config': [(16, kernel, stride) for _, kernel, stride in
                                    MODEL_PARAMS['extractor_conv_layer_config']],
    'encoder_embed_dim': 32,
    'encoder_pos_conv_groups': 4,
    'encoder_num_layers': 2,
    'encoder_num_heads': 4,
    'encoder_ff_interm_features': 64,
}
POSITION = 'encoder.transformer.pos_conv_embed.conv.'


def pinned_checkpoint_keys(state):
    # Modern parametrizations save different keys than the actual MMS_FA file.
    for index, name in enumerate(('weight_g', 'weight_v')):
        state[POSITION + name] = state.pop(POSITION + f'parametrizations.weight.original{index}')
    return state


def torchaudio_reference(torchaudio):
    model = torchaudio.models.wav2vec2_model(**{**PARAMS, 'aux_num_out': 31}).eval()

    def run(waveform):
        logits, _ = model(waveform)
        return logits

    return pinned_checkpoint_keys(model.state_dict()), run


def torch_reference():
    # Compose the oracle using modules, including PyTorch's pre-LN encoder
    # layer with packed QKV weights. Export its state in checkpoint order.
    nn = torch.nn
    front = []
    state = {}

    def save(prefix, module):
        state.update({f'{prefix}.{name}': value for name, value in module.state_dict().items()})

    channels = 1
    for index, (width, kernel, stride) in enumerate(PARAMS['extractor_conv_layer_config']):
        conv, norm = nn.Conv1d(channels, width, kernel, stride), nn.LayerNorm(width)
        save(f'feature_extractor.conv_layers.{index}.conv', conv)
        save(f'feature_extractor.conv_layers.{index}.layer_norm', norm)
        front.append((conv, norm))
        channels = width
    embed = PARAMS['encoder_embed_dim']
    projection = nn.Sequential(nn.LayerNorm(channels), nn.Linear(channels, embed))
    save('encoder.feature_projection.layer_norm', projection[0])
    save('encoder.feature_projection.projection', projection[1])
    kernel = PARAMS['encoder_pos_conv_kernel']
    positional = nn.utils.parametrizations.weight_norm(nn.Conv1d(
        embed, embed, kernel, padding=kernel // 2, groups=PARAMS['encoder_pos_conv_groups']), dim=2)
    save(POSITION.rstrip('.'), positional)

    encoder = nn.Sequential(*(nn.TransformerEncoderLayer(
        embed, PARAMS['encoder_num_heads'], PARAMS['encoder_ff_interm_features'], dropout=0.0,
        activation='gelu', batch_first=True, norm_first=True).eval() for _ in range(PARAMS['encoder_num_layers'])))
    for index, layer in enumerate(encoder):
        prefix = f'encoder.transformer.layers.{index}'
        for name, weight, bias in zip(('q', 'k', 'v'), layer.self_attn.in_proj_weight.detach().chunk(3),
                                      layer.self_attn.in_proj_bias.detach().chunk(3)):
            state[f'{prefix}.attention.{name}_proj.weight'] = weight
            state[f'{prefix}.attention.{name}_proj.bias'] = bias
        save(prefix + '.attention.out_proj', layer.self_attn.out_proj)
        save(prefix + '.layer_norm', layer.norm1)
        save(prefix + '.final_layer_norm', layer.norm2)
        save(prefix + '.feed_forward.intermediate_dense', layer.linear1)
        save(prefix + '.feed_forward.output_dense', layer.linear2)

    output = nn.Sequential(nn.LayerNorm(embed), nn.Linear(embed, 31)).eval()
    save('encoder.transformer.layer_norm', output[0])
    save('aux', output[1])
    gelu = nn.GELU()

    def run(waveform):
        feature = waveform.unsqueeze(1)
        for conv, norm in front:
            feature = gelu(norm(conv(feature).movedim(1, 2))).movedim(2, 1)
        feature = projection(feature.movedim(1, 2))
        position = gelu(positional(feature.movedim(2, 1)))
        feature = feature + position.movedim(1, 2)[:, :feature.shape[1]]
        return output(encoder(feature))

    return pinned_checkpoint_keys(state), run


@unittest.skipIf(torch is None, 'torch is unavailable')
class MmsFaModelTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        torch.set_num_threads(2)
        torch.manual_seed(42)
        try:
            import torchaudio
        except (ImportError, OSError, RuntimeError):
            cls.state, run = torch_reference()
            print('MMS_FA differential oracle: torch.nn')
        else:
            cls.state, run = torchaudio_reference(torchaudio)
            print('MMS_FA differential oracle: torchaudio')
        cls.reference = staticmethod(run)

    def test_logits_across_production_crop_lengths(self):
        with torch.inference_mode():
            weights = prepare_mms_fa(self.state, torch, params=PARAMS)
            generator = torch.Generator().manual_seed(17)
            for samples in (400, 3200, 4639, 320000):
                with self.subTest(samples=samples):
                    waveform = torch.randn((1, samples), generator=generator)
                    reference = self.reference(waveform)
                    expected = reference[..., [0, *range(4, 31)]]
                    actual = mms_fa_logits(waveform, weights, torch, heads=PARAMS['encoder_num_heads'])
                    self.assertEqual(actual.shape, (1, (samples - 400) // 320 + 1, 28))
                    self.assertEqual(actual.dtype, torch.float32)
                    self.assertLessEqual((actual - expected).abs().max().item(), 1e-5)

    def test_invalid_checkpoint_is_refused(self):
        missing = self.state.copy()
        missing.pop('aux.weight')
        with self.assertRaisesRegex(ValueError, 'missing.*aux.weight'):
            prepare_mms_fa(missing, torch, params=PARAMS)
        with self.assertRaisesRegex(ValueError, 'unexpected.*extra'):
            prepare_mms_fa({**self.state, 'extra': torch.zeros(1)}, torch, params=PARAMS)
        with self.assertRaisesRegex(ValueError, 'aux.bias must have shape'):
            prepare_mms_fa({**self.state, 'aux.bias': torch.zeros(28)}, torch, params=PARAMS)


if __name__ == '__main__':
    unittest.main(verbosity=2)
