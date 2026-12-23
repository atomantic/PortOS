/** Maps local provider runtimes to shared badge labels, colors, and descriptions. */
import { localRuntimeKind } from '../../../../server/lib/modelPinMembership.js';

const GPU_MEMORY_NOTE = 'It holds the whole GPU, so stop it before running local image/video generation.';

export const RUNTIME_BADGE_META = {
  llama: {
    label: 'LLAMA.CPP / DFLASH',
    badgeClass: 'bg-purple-500/20 text-purple-300 border border-purple-500/30',
    descriptionClass: 'text-purple-300/90',
    endpointClass: 'text-purple-200',
    description: 'Local llama.cpp / llama-server harness',
    detail: 'Supports DFlash 2 speculative drafting.',
  },
  vllm: {
    label: 'vLLM / DFLASH2',
    badgeClass: 'bg-emerald-500/20 text-emerald-300 border border-emerald-500/30',
    descriptionClass: 'text-emerald-300/90',
    endpointClass: 'text-emerald-200',
    description: 'Local vLLM container',
    detail: `Qwen3.8-27B with DFlash 2 drafting. ${GPU_MEMORY_NOTE}`,
    fleet: {
      description: 'Fleet vLLM runtime',
      detail: 'Qwen3.8-27B with DFlash 2 drafting. This PortOS sends work over the private network; runtime lifecycle stays on the GPU host.',
    },
  },
  sglang: {
    label: 'SGLANG',
    badgeClass: 'bg-amber-500/20 text-amber-300 border border-amber-500/30',
    descriptionClass: 'text-amber-300/90',
    endpointClass: 'text-amber-200',
    description: 'Local SGLang container',
    detail: `Qwen3.8-27B on a Hopper or Blackwell card. ${GPU_MEMORY_NOTE}`,
  },
  mtplx: {
    label: 'MTPLX',
    badgeClass: 'bg-blue-500/20 text-blue-300 border border-blue-500/30',
    description: 'MTPLX runtime with native multi-token prediction on Apple Silicon.',
  },
  slotstream: {
    label: 'SLOTSTREAM',
    badgeClass: 'bg-cyan-500/20 text-cyan-300 border border-cyan-500/30',
    description: 'Slotstream runtime for SSD-streamed mixture-of-experts models on Apple Silicon.',
  },
  splash: {
    label: 'SPLASH',
    badgeClass: 'bg-indigo-500/20 text-indigo-300 border border-indigo-500/30',
    description: 'Splash runtime for Inkling 2 Mini.',
  },
  mkserve: {
    label: 'MKSERVE',
    badgeClass: 'bg-sky-500/20 text-sky-300 border border-sky-500/30',
    description: 'mkserve runtime for Inkling 2 Mini.',
  },
  omlx: {
    label: 'OMLX',
    badgeClass: 'bg-teal-500/20 text-teal-300 border border-teal-500/30',
    description: 'oMLX runtime for MLX models on Apple Silicon.',
  },
  rapidmlx: {
    label: 'RAPID-MLX',
    badgeClass: 'bg-rose-500/20 text-rose-300 border border-rose-500/30',
    description: 'Rapid-MLX runtime for MLX models on Apple Silicon.',
  },
};

export const runtimeBadgeMeta = (provider) => RUNTIME_BADGE_META[localRuntimeKind(provider)];
