/** MuScriptor size tiers and balanced default shared by transcription, route schemas and UI. */

// The argparse choices in scripts/ml/transcribe_muscriptor.py are pinned by a parity test.
export const MUSCRIPTOR_MODELS = Object.freeze(['small', 'medium', 'large']);
export const DEFAULT_MUSCRIPTOR_MODEL = 'medium';

// Immutable Hugging Face pins, passed to the sidecar. Gated MuScriptor/muscriptor-<size> repos.
export const MUSCRIPTOR_REVISIONS = Object.freeze({
  small: '8c127f603b807520fa465c838e9bfee8a91ada4e',
  medium: 'f32236969308476e01fd3aae67357de5feb05a2d',
  large: '8809fdfbed2affa7ade94a7059e746e3880720e7',
});

// beat_this "final0" tempo checkpoint, mirrored in the public MuScriptor/assets repo.
export const MUSCRIPTOR_BEAT_CHECKPOINT = Object.freeze({
  revision: 'd5a717bd2adc31ff3c552f85f7293e6781bfbdde',
  sha256: '8c328b45f59d8dd3dff219253ff6a8d6482be57d0133a29140e2febbf8eb8331',
});
