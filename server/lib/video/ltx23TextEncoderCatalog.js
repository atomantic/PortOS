/** Shared pinned Gemma 3 checkpoints for LTX-2.3 conditioning, independent of LTX-2.5's Gemma 4 tower. */

const GEMMA3_CONFIG_FILES = Object.freeze([
  'added_tokens.json', 'chat_template.json', 'config.json', 'generation_config.json',
  'model.safetensors.index.json', 'preprocessor_config.json', 'processor_config.json',
  'special_tokens_map.json', 'tokenizer.json', 'tokenizer.model', 'tokenizer_config.json',
]);

const shardFiles = count => Array.from({ length: count }, (_, i) =>
  `model-${String(i + 1).padStart(5, '0')}-of-${String(count).padStart(5, '0')}.safetensors`);

const choice = ({ shards, ...entry }) => Object.freeze({
  ...entry,
  files: Object.freeze([...GEMMA3_CONFIG_FILES, ...shardFiles(shards)]),
});

// The stock/shared default can remain a customized registry entry. Explicit render
// choices have immutable pins and exact file sets independent of that default.
export const GEMMA3_ENCODER_CHOICES = Object.freeze([
  choice({
    id: 'gemma-4bit', label: 'Gemma 3 12B 4-bit (smaller)',
    repo: 'mlx-community/gemma-3-12b-it-4bit', revision: '86cc6a8dedbc456dd0e4af01a9d09f396f77e558',
    shards: 2, sizeBytes: 8068018787,
  }),
  choice({
    id: 'gemma-bf16', label: 'Gemma 3 12B bf16 (full precision)',
    repo: 'mlx-community/gemma-3-12b-it-bf16', revision: 'b8b9b412cb795bd6115fdce8c9a0ef0d1664db3a',
    shards: 5, sizeBytes: 26427893973,
  }),
]);
const sharedEntry = ({ id, repo, revision }, label) => ({ id, label, repo, revision });
export const SHARED_GEMMA3_ENCODERS = Object.freeze([
  sharedEntry(GEMMA3_ENCODER_CHOICES[0], 'Gemma 3 12B 4-bit (smallest, ~7 GB)'),
  { id: 'gemma-qat-4bit', label: 'Gemma 3 12B QAT 4-bit (better, ~8 GB, LM Studio)', repo: 'mlx-community/gemma-3-12b-it-qat-4bit', revision: '66fc51ef25778c03d33c4c8bc446973d062e73f4', localPath: '~/.lmstudio/models/mlx-community/gemma-3-12b-it-qat-4bit' },
  sharedEntry(GEMMA3_ENCODER_CHOICES[1], 'Gemma 3 12B bf16 (default, best quality, ~24 GB)'),
]);
