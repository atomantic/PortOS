import { describe, expect, it } from 'vitest';
import { modelScanKey, scanTargetFromModelId, isHfRepoId } from './modelScanTarget.js';

describe('scanTargetFromModelId', () => {
  it('reads Ollama and LM Studio Hugging Face ids and ignores registry names', () => {
    expect(scanTargetFromModelId('ollama', 'hf.co/example/Demo-GGUF:Q4_K_M')).toEqual({ repo: 'example/Demo-GGUF', quant: 'Q4_K_M' });
    expect(scanTargetFromModelId('ollama', 'hf.co/example/demo-gguf:latest')).toEqual({ repo: 'example/demo-gguf', quant: null });
    expect(scanTargetFromModelId('ollama', 'llama3.2')).toBeNull();
    expect(scanTargetFromModelId('lmstudio', 'example/Demo-GGUF@UD-Q4_K_XL')).toEqual({ repo: 'example/Demo-GGUF', quant: 'UD-Q4_K_XL' });
    expect(scanTargetFromModelId('lmstudio', 'example/Demo-GGUF')).toEqual({ repo: 'example/Demo-GGUF', quant: null });
    expect(scanTargetFromModelId('lmstudio', 'https://huggingface.co/example/Demo-GGUF')).toEqual({ repo: 'example/Demo-GGUF', quant: null });
    expect(scanTargetFromModelId('lmstudio', 'qwen-local')).toBeNull();
    expect(scanTargetFromModelId('ollama', 'hf.co/../etc:Q4')).toBeNull();
  });

  it('keys both backends spellings of one build to the same record', () => {
    const ollama = scanTargetFromModelId('ollama', 'hf.co/example/demo-gguf:q4_k_m');
    const lmstudio = scanTargetFromModelId('lmstudio', 'example/Demo-GGUF@Q4_K_M');
    expect(modelScanKey(ollama)).toBe('example/demo-gguf:q4_k_m');
    expect(modelScanKey(lmstudio)).toBe(modelScanKey(ollama));
    expect(modelScanKey({ repo: 'Example/Demo' })).toBe('example/demo');
    expect(isHfRepoId('owner/name')).toBe(true);
    expect(isHfRepoId('owner')).toBe(false);
  });
});
