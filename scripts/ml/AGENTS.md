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
- **Every `*_test.py` needs a `.test.js` wrapper** so CI runs it (see
  `align_lyrics_ctc.test.js`). A test that needs an optional package skips with
  a printed reason instead of installing it.
- Keep Python files LF and do not assert on raw line endings (Windows CI).
