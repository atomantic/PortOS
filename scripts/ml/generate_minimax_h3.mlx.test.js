import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { captureWarnings, importRunner, pyBin, runPython, stubImage, stubPin } from './generate_minimax_h3.test.fixture.js';

// The final-norm synthesis is the one helper here that actually needs mlx (it
// writes a real safetensors). CI's bare python3 is Linux and has no mlx wheel,
// so probe once and skip just that case rather than making the whole file
// macOS-only — every other helper is import-free by design.
const hasMlx = (() => {
  try {
    execFileSync(pyBin, ['-c', 'import mlx.core'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();

// The served-embedding cases below round-trip real tensors AND describe them
// through numpy, so an interpreter carrying mlx but not numpy would fail them
// rather than skip. Probed together for that reason — hasMlx alone gates the
// final-norm case above, which genuinely needs only mlx.
const hasEmbeddingStack = (() => {
  try {
    execFileSync(pyBin, ['-c', 'import mlx.core, numpy'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();

describe.skipIf(!pyBin)('generate_minimax_h3.py', () => {
  it.skipIf(!hasMlx)('synthesizes the missing final norm in the substitute key namespace', () => {
    const output = runPython(`${importRunner}\n${[
      'import json, tempfile',
      'with tempfile.TemporaryDirectory() as temp:',
      '    root = Path(temp)',
      '    checkpoint = root / "FL2VA"',
      '    (checkpoint / "text_encoder").mkdir(parents=True)',
      '    (checkpoint / "text_encoder" / "config.json").write_text(json.dumps({"text_config": {"hidden_size": 8}}))',
      '    substitute = root / "substitute.safetensors"',
      '    substitute.write_text("swapped")',
      '    shim = runner.build_encoder_shim(checkpoint, root / "shims", "heretic-bf16", [substitute], "model.norm.weight")',
      '    import mlx.core as mx',
      '    loaded = mx.load(str(shim / "text_encoder" / "_portos_final_norm.safetensors"))',
      '    key = next(iter(loaded))',
      '    print(json.dumps({"key": key, "shape": list(loaded[key].shape), "values": loaded[key].tolist()}))',
    ].join('\n')}`);
    const result = JSON.parse(output);
    // Written under the SUBSTITUTE's namespace so the prefix map rewrites it
    // like every other key — writing the post-map name would leave it unmapped
    // and the parameter still missing.
    expect(result.key).toBe('model.norm.weight');
    expect(result.shape).toEqual([8]);
    expect(result.values).toEqual(Array(8).fill(1));
  });

  // The primary suite covers key and retention arithmetic, which needs neither mlx
  // nor numpy. These last cases round-trip real tensors and describe them
  // through numpy, so they run only where both import (CI's bare python3 is
  // Linux, which has no mlx wheel).
  describe.skipIf(!hasEmbeddingStack)('served embeddings', () => {
    // The stand-in encoder returns the same shape the pinned `encode` does —
    // `(mx.array, np.ndarray[int64])` — and records every call, which is how a
    // hit is told from a recompute.
    const stubEncoder = stubPin([
      '    calls = []',
      '    def encode(self, prompt, images=None):',
      '        MiniMaxH3TextEncoder.calls.append((prompt, len(images or [])))',
      '        return (mx.arange(12).reshape(1, 3, 4).astype(mx.bfloat16),',
      '                np.array([0, 1, 0], dtype=np.int64))',
    ], ['import mlx.core as mx', 'import numpy as np']);

    // Reported as a float32 view: bfloat16 widens to it losslessly, so equal
    // float32 bytes mean bit-identical bfloat16 — and numpy has no bfloat16 of
    // its own to hash directly.
    const describeResult = [
      'def describe(pair):',
      '    hidden, tags = pair',
      '    return {"dtype": str(hidden.dtype), "shape": list(hidden.shape),',
      '            "bytes": hashlib.sha256(np.asarray(hidden.astype(mx.float32)).tobytes()).hexdigest(),',
      '            "tagsDtype": str(tags.dtype), "tags": tags.tolist()}',
    ];

    it('serves a second render of the same request byte-identically, without re-encoding', () => {
      const output = runPython(`${importRunner}\n${stubEncoder}\n${stubImage}\n${[
        'import hashlib, json, mlx.core as mx, numpy as np, tempfile',
        captureWarnings,
        ...describeResult,
        'with tempfile.TemporaryDirectory() as temp:',
        '    cache = runner.prepare_prompt_embedding_cache(Path(temp) / "embeddings")',
        '    runner.install_prompt_embedding_cache(cache, {"runtime_revision": "rev"})',
        '    encoder = MiniMaxH3TextEncoder()',
        '    keyframe = StubImage("RGB", (2, 2), b"IMAGE-A")',
        '    cold = describe(encoder.encode("a prompt", [keyframe]))',
        '    # A second decode of the same frame, as a re-render would hand it over.',
        '    hit = describe(encoder.encode("a prompt", [StubImage("RGB", (2, 2), b"IMAGE-A")]))',
        '    print(json.dumps({"cold": cold, "hit": hit, "calls": MiniMaxH3TextEncoder.calls,',
        '                      "entries": [path.name for path in cache.iterdir()]}))',
      ].join('\n')}`);
      const result = JSON.parse(output.trim().split(/\r?\n/).pop());
      expect(result.hit).toEqual(result.cold);
      expect(result.hit.dtype).toBe('mlx.core.bfloat16');
      // The DiT reads `token_tags` as a numpy ndarray, so a hit has to hand back
      // one rather than the mx.array the entry stores.
      expect(result.hit.tagsDtype).toBe('int64');
      // One encode for two renders.
      expect(result.calls).toEqual([['a prompt', 1]]);
      expect(result.entries).toEqual([expect.stringMatching(/^[0-9a-f]{64}\.safetensors$/)]);
    });

    // The same prompt against a different keyframe is a different request, and
    // serving the first one's embedding would be a silently wrong render.
    it('re-encodes the same prompt when the keyframe changes', () => {
      const output = runPython(`${importRunner}\n${stubEncoder}\n${stubImage}\n${[
        'import json, mlx.core as mx, numpy as np, tempfile',
        captureWarnings,
        'with tempfile.TemporaryDirectory() as temp:',
        '    cache = runner.prepare_prompt_embedding_cache(Path(temp) / "embeddings")',
        '    runner.install_prompt_embedding_cache(cache, {"runtime_revision": "rev"})',
        '    encoder = MiniMaxH3TextEncoder()',
        '    encoder.encode("a prompt", [StubImage("RGB", (2, 2), b"IMAGE-A")])',
        '    encoder.encode("a prompt", [StubImage("RGB", (2, 2), b"IMAGE-B")])',
        '    # And text-to-video, which shares neither entry.',
        '    encoder.encode("a prompt")',
        '    print(json.dumps({"calls": len(MiniMaxH3TextEncoder.calls),',
        '                      "entries": len(list(cache.iterdir()))}))',
      ].join('\n')}`);
      expect(JSON.parse(output.trim().split(/\r?\n/).pop())).toEqual({ calls: 3, entries: 3 });
    });

    it('discards a truncated entry and recomputes instead of failing the render', () => {
      const output = runPython(`${importRunner}\n${stubEncoder}\n${[
        'import hashlib, json, mlx.core as mx, numpy as np, tempfile',
        captureWarnings,
        ...describeResult,
        'with tempfile.TemporaryDirectory() as temp:',
        '    cache = runner.prepare_prompt_embedding_cache(Path(temp) / "embeddings")',
        '    runner.install_prompt_embedding_cache(cache, {"runtime_revision": "rev"})',
        '    encoder = MiniMaxH3TextEncoder()',
        '    cold = describe(encoder.encode("a prompt"))',
        '    entry = next(cache.iterdir())',
        '    entry.write_bytes(entry.read_bytes()[:16])',
        '    recovered = describe(encoder.encode("a prompt"))',
        '    print(json.dumps({"cold": cold, "recovered": recovered,',
        '                      "calls": MiniMaxH3TextEncoder.calls,',
        '                      "rewritten": entry.stat().st_size > 16}))',
      ].join('\n')}`);
      expect(output).toMatch(/Discarding an unreadable MiniMax H3 prompt-embedding cache entry/);
      const result = JSON.parse(output.trim().split(/\r?\n/).pop());
      expect(result.recovered).toEqual(result.cold);
      expect(result.calls).toHaveLength(2);
      // The bad entry is replaced, not merely skipped, so the next render hits.
      expect(result.rewritten).toBe(true);
    });

    // A cache that stops being writable mid-render still must not cost the
    // render — the embedding is already computed by the time the store fails.
    it.skipIf(process.platform === 'win32')('returns the freshly-encoded embedding when the entry cannot be stored', () => {
      const output = runPython(`${importRunner}\n${stubEncoder}\n${[
        'import hashlib, json, mlx.core as mx, numpy as np, os, tempfile',
        captureWarnings,
        ...describeResult,
        'with tempfile.TemporaryDirectory() as temp:',
        '    cache = runner.prepare_prompt_embedding_cache(Path(temp) / "embeddings")',
        '    runner.install_prompt_embedding_cache(cache, {"runtime_revision": "rev"})',
        '    os.chmod(cache, 0o500)',
        '    try:',
        '        result = describe(MiniMaxH3TextEncoder().encode("a prompt"))',
        '    finally:',
        '        os.chmod(cache, 0o700)',
        '    print(json.dumps({"result": result, "entries": [path.name for path in cache.iterdir()]}))',
      ].join('\n')}`);
      expect(output).toMatch(/prompt embedding not cached/);
      const result = JSON.parse(output.trim().split(/\r?\n/).pop());
      expect(result.result.tags).toEqual([0, 1, 0]);
      expect(result.entries).toEqual([]);
    });
  });
});
