/** One-line names for a default-model selection, shared by the chip and its editor. */
export const describeSelection = (selection) => [selection?.providerName, selection?.model || 'default model', selection?.effort]
  .filter(Boolean).join(' · ') || 'not set';

export const describeDefaultModel = (snapshot) => {
  if (snapshot.status === 'loading') return 'Loading model…';
  if (!snapshot.providerId) return 'No provider';
  return describeSelection(snapshot);
};
