// Shared labels for the saved preference and the immutable policy used by a report.
export const EVALUATION_POLICIES = {
  conservative: { label: 'Conservative', description: 'Choose only known low engineering risk. Prefer smaller, well-supported changes.' },
  balanced: { label: 'Balanced', description: 'Allow known low or medium engineering risk. Balance lasting improvements against implementation scope.' },
  'long-term-correctness': { label: 'Long-term correctness', description: 'Also allow known high engineering risk when evidence supports a root-cause fix over a short-term workaround. Unknown risk and unsafe plans remain blocked.' },
};
export const DEFAULT_EVALUATION_POLICY = 'balanced';
