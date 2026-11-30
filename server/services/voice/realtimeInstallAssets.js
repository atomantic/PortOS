// Pinned Sophon Mac engine files and the public HF model revisions; no upstream installer is executed.
export const SOPHON_REVISION = '7f745c695ed195b38f6debcbf71dc989a3c4c1fd';
export const SOPHON_SOURCE = Object.freeze({
  'adapt.py': '28f48a289678548c758189cf2cc4e51b7b84cf4d1903468c5e9af944b659bb2b',
  'engine.py': '4e4b3377a270b472e5a49d4bcafe376ff5366902e11837df79b737dcf1be6037',
  'mlx_ear.py': 'a632b4f10188638b170f8046c9d526a5f82e7ad553b5120824f93edec9f7c8c4',
  'system_prompt.json': '0c646f55332a6946e88b4d74682ff3c89b246cc4c8a006467b38e7736b33a94b',
});

const shared = [
  'config.json',
  'ear/config.json',
  'ear/ear.safetensors',
  'ear/preprocessor_config.json',
  'talker/config.json',
  'talker/configuration.json',
  'talker/generation_config.json',
  'talker/merges.txt',
  'talker/model.safetensors',
  'talker/preprocessor_config.json',
  'talker/speech_tokenizer/config.json',
  'talker/speech_tokenizer/configuration.json',
  'talker/speech_tokenizer/model.safetensors',
  'talker/speech_tokenizer/preprocessor_config.json',
  'talker/tokenizer_config.json',
  'talker/vocab.json',
  'thinker_mlx/added_tokens.json',
  'thinker_mlx/chat_template.jinja',
  'thinker_mlx/config.json',
  'thinker_mlx/generation_config.json',
  'thinker_mlx/merges.txt',
  'thinker_mlx/model.safetensors.index.json',
  'thinker_mlx/special_tokens_map.json',
  'thinker_mlx/tokenizer.json',
  'thinker_mlx/tokenizer_config.json',
  'thinker_mlx/vocab.json',
  'voices/brand_en.npy',
  'voices/brand_zh.npy',
  'voices/chelsie_en.npy',
  'voices/chelsie_zh.npy',
];
const shards32B = Array.from({ length: 16 }, (_, index) =>
  `thinker_mlx/model-${String(index).padStart(5, '0')}.safetensors`);

export const SOPHON_MODELS = Object.freeze({
  '4B': { repo: 'adventists-ai/Sophon-Realtime-4B-Flash-MLX',
    revision: 'eb3faa03916b3b1cd569e5423f7637f184328080', ramGiB: 16, diskGB: 12,
    files: [...shared, 'thinker_mlx/model.safetensors'],
  },
  '32B': { repo: 'adventists-ai/Sophon-Realtime-32B-Flash-4bit-MLX',
    revision: 'da67441689ec57061609f16dae2d8b10aeb68024', ramGiB: 32, diskGB: 30,
    files: [...shared, ...shards32B],
  },
});
