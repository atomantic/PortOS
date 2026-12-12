"""Owned float32 inference for the digest-pinned MMS_FA checkpoint."""

# MMS_FA's fixed Wav2Vec2 layout. Training-only settings document the reference
# model configuration and are inactive in this inference path.
MODEL_PARAMS = {
    'extractor_mode': 'layer_norm',
    'extractor_conv_layer_config': [(512, 10, 5)] + [(512, 3, 2)] * 4 + [(512, 2, 2)] * 2,
    'extractor_conv_bias': True,
    'encoder_embed_dim': 1024,
    'encoder_projection_dropout': 0.0,
    'encoder_pos_conv_kernel': 128,
    'encoder_pos_conv_groups': 16,
    'encoder_num_layers': 24,
    'encoder_num_heads': 16,
    'encoder_attention_dropout': 0.0,
    'encoder_ff_interm_features': 4096,
    'encoder_ff_interm_dropout': 0.1,
    'encoder_dropout': 0.0,
    'encoder_layer_norm_first': True,
    'encoder_layer_drop': 0.1,
    'aux_num_out': 28,
}
POSITION = 'encoder.transformer.pos_conv_embed.conv'
PROJECTION = 'encoder.feature_projection'
ENCODER = 'encoder.transformer'
STRIDES = tuple(stride for _, _, stride in MODEL_PARAMS['extractor_conv_layer_config'])


def _checkpoint_shapes(params):
    shapes = {}

    def pair(name, shape):
        shapes[name + '.weight'] = shape
        shapes[name + '.bias'] = shape[:1]

    channels = 1
    for index, (width, kernel, _) in enumerate(params['extractor_conv_layer_config']):
        prefix = f'feature_extractor.conv_layers.{index}'
        pair(prefix + '.conv', (width, channels, kernel))
        pair(prefix + '.layer_norm', (width,))
        channels = width
    embed = params['encoder_embed_dim']
    inner = params['encoder_ff_interm_features']
    kernel = params['encoder_pos_conv_kernel']
    groups = params['encoder_pos_conv_groups']
    pair(PROJECTION + '.layer_norm', (channels,))
    pair(PROJECTION + '.projection', (embed, channels))
    # These legacy key names are part of the pinned fairseq checkpoint format.
    shapes[POSITION + '.weight_g'] = (1, 1, kernel)
    shapes[POSITION + '.weight_v'] = (embed, embed // groups, kernel)
    shapes[POSITION + '.bias'] = (embed,)
    pair(ENCODER + '.layer_norm', (embed,))
    for index in range(params['encoder_num_layers']):
        prefix = f'{ENCODER}.layers.{index}'
        for name in ('q_proj', 'k_proj', 'v_proj', 'out_proj'):
            pair(f'{prefix}.attention.{name}', (embed, embed))
        pair(prefix + '.layer_norm', (embed,))
        pair(prefix + '.feed_forward.intermediate_dense', (inner, embed))
        pair(prefix + '.feed_forward.output_dense', (embed, inner))
        pair(prefix + '.final_layer_norm', (embed,))
    pair('aux', (params['aux_num_out'] + 3, embed))
    return shapes


def prepare_mms_fa(state, torch, *, params=MODEL_PARAMS):
    """Validate raw checkpoint tensors and prepare the float32 inference weights."""
    shapes = _checkpoint_shapes(params)
    missing, unexpected = shapes.keys() - state.keys(), state.keys() - shapes.keys()
    if missing or unexpected:
        raise ValueError(f'MMS_FA checkpoint keys differ: missing {sorted(missing)}, unexpected {sorted(unexpected)}.')
    for key, shape in shapes.items():
        if not isinstance(state[key], torch.Tensor) or tuple(state[key].shape) != shape:
            raise ValueError(f'MMS_FA checkpoint tensor {key} must have shape {shape}.')

    weights = {key: state[key].to(dtype=torch.float32) for key in shapes}
    # The fairseq head has 31 outputs. MMS_FA drops dictionary rows 1–3.
    for key in ('aux.weight', 'aux.bias'):
        rows = weights[key]
        weights[key] = torch.cat((rows[:1], rows[4:]))
    gain = weights.pop(POSITION + '.weight_g')
    direction = weights.pop(POSITION + '.weight_v')
    # Use the same aten operation as Torch weight_norm. An explicit multiply
    # and divide rounds differently, and those errors accumulate across layers.
    weights[POSITION + '.weight'] = torch._weight_norm(direction, gain, 2)
    return weights


def mms_fa_logits(waveform, weights, torch, heads=16):
    """Return (batch, frames, 28) logits for unpadded waveforms."""
    F = torch.nn.functional

    def dense(name, values):
        return F.linear(values, weights[name + '.weight'], weights[name + '.bias'])

    def norm(name, values):
        return F.layer_norm(values, (values.shape[-1],), weights[name + '.weight'], weights[name + '.bias'])

    hidden = waveform[:, None]
    for index, stride in enumerate(STRIDES):
        prefix = f'feature_extractor.conv_layers.{index}'
        hidden = F.conv1d(hidden, weights[prefix + '.conv.weight'], weights[prefix + '.conv.bias'], stride=stride)
        hidden = F.gelu(norm(prefix + '.layer_norm', hidden.transpose(1, 2)).transpose(1, 2))
    hidden = dense(PROJECTION + '.projection', norm(PROJECTION + '.layer_norm', hidden.transpose(1, 2)))

    kernel = weights[POSITION + '.weight']
    groups = kernel.shape[0] // kernel.shape[1]
    # Padding half of the even kernel adds one trailing frame.
    position = F.conv1d(hidden.transpose(1, 2), kernel, weights[POSITION + '.bias'],
                        padding=kernel.shape[-1] // 2, groups=groups)[..., :-1]
    hidden = hidden + F.gelu(position).transpose(1, 2)
    layer_count = sum(key.endswith('.attention.q_proj.weight') for key in weights)
    for index in range(layer_count):
        prefix = f'{ENCODER}.layers.{index}'
        normalized = norm(prefix + '.layer_norm', hidden)
        q, k, v = [dense(f'{prefix}.attention.{name}_proj', normalized).unflatten(-1, (heads, -1)).transpose(1, 2)
                   for name in ('q', 'k', 'v')]
        attended = F.scaled_dot_product_attention(q, k, v).transpose(1, 2).flatten(2)
        hidden = hidden + dense(prefix + '.attention.out_proj', attended)
        normalized = norm(prefix + '.final_layer_norm', hidden)
        expanded = F.gelu(dense(prefix + '.feed_forward.intermediate_dense', normalized))
        hidden = hidden + dense(prefix + '.feed_forward.output_dense', expanded)
    return dense('aux', norm(ENCODER + '.layer_norm', hidden))
