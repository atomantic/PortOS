# scripts/ml conventions

Python sidecars that `server/` spawns for image, music and transcription work.

- **Shared helpers live in `_runner_common.py`.** Anything generic (stage and
  result output, WAV read/write, stereo orientation, resampling, device
  picking, HF error mapping) goes there, not in a runner. Search it before
  adding a helper; do not copy one between runners.
- **Stdlib only at import.** `_runner_common.py` must import in a venv that has
  no torch, numpy or PIL yet. Heavy modules are imported inside the function
  that needs them, and `np` is passed in as a parameter (`to_stereo(audio, np)`).
- **Wire protocol** (parsed by `server/lib/sidecarProcess.js`): progress is
  `STAGE:<name>[:<detail>]` on stderr via `log_stage`; the final answer is one
  `RESULT:<json>` line on stdout via `emit_result`. Both are flushed. Never
  hand-write either `print`.
- **Checkpoint revisions belong to the JS model tables** and arrive through
  `--revision`. A runner never hardcodes or floats a revision.
- **Every `*_test.py` and `test_*.py` needs a `.test.js` wrapper** so CI runs it
  (enforced by `server/test/guards/repo/mlPythonTestWrappers.test.js`; see
  `align_lyrics_ctc.test.js`, `lora_effect_probe.test.js`, and
  `avatarforcing/avatarforcing.test.js`). A test that needs an optional package
  skips cleanly locally when no capable interpreter resolves, instead of
  installing it. To run a `numpy`-backed wrapper locally, point
  `PORTOS_TEST_PYTHON` at a `numpy`-capable interpreter (and optionally set
  `CI_EXPECT_NUMPY_PYTHON=true` to fail instead of skipping). When adding a new
  `numpy`-backed wrapper that must run in CI, mark line 1 with
  `// test-memo: never`, fail when `CI_EXPECT_NUMPY_PYTHON === 'true'` and no
  `numpy` interpreter resolves, register the suite in `NUMPY_PYTHON_SUITES` in
  `scripts/run-ci-tests.js`, and co-locate it in the `ctc-numpy-venv` group in
  `scripts/lib/serverShardRebalance.js` and
  `scripts/lib/serverShardOwners.generated.json` so a single shard owns the
  cached `ctc-venv`.
- Keep Python files LF and do not assert on raw line endings (Windows CI).
