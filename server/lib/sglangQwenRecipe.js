/** Explain whether the detected NVIDIA hardware can run the documented SGLang Qwen stack. */

function supportsSglangGpu(gpu) {
  const major = Number.parseInt(String(gpu?.computeCap ?? '').split('.')[0], 10);
  // Hopper and Blackwell have recipes. VRAM only selects settings within Blackwell.
  return major >= 9;
}

/**
 * Why this host cannot run the SGLang stack, or `null` when it can. Prose the
 * readiness checklist renders verbatim, so each case names where the operator
 * should go instead.
 *
 * The `'unknown'` probe status is NOT collapsed into "no GPU": a wedged or
 * ancient `nvidia-smi` says nothing about the hardware, and telling an H200
 * owner they have no NVIDIA card would send them to the wrong fix entirely.
 *
 * @param {{platform?:string, status?:string, gpus?:Array<object>}} [host]
 * @returns {string|null}
 */
export function sglangUnsupportedReason({ platform = process.platform, status, gpus = [] } = {}) {
  if (platform === 'darwin') {
    return 'The SGLang Qwen3.8-27B stack needs an NVIDIA Hopper or Blackwell GPU and a Linux container runtime. On Apple Silicon use the MTPLX or llama.cpp DSpark presets instead.';
  }
  if (status === 'absent') {
    return 'No NVIDIA GPU was detected on this host, so there is no card to give the SGLang container.';
  }
  if (status === 'unknown') {
    return 'PortOS could not read this host\'s NVIDIA GPUs (`nvidia-smi` is installed but would not answer), so it cannot tell whether the SGLang recipe fits this card. Fix the driver — or start the container yourself following docs/features/local-llm-runtimes.md#sglang-on-hopper-or-blackwell — rather than reading this as "no GPU".';
  }
  if (status === 'available' && !(Array.isArray(gpus) ? gpus : []).some(supportsSglangGpu)) {
    return 'The SGLang Qwen3.8-27B cookbook publishes no recipe for this card. Ampere 24 GB (RTX 3090) is served by the vLLM container instead — see docs/features/local-llm-runtimes.md#vllm-on-rtx-3090.';
  }
  return null;
}
