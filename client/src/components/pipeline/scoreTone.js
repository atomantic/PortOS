// Badge tone (text + border classes) for a 0-10 judge/quality score; `null` means "not scored yet".
export const scoreTone = (v) => {
  if (v == null) return 'text-gray-400 border-port-border';
  if (v >= 7) return 'text-port-success border-port-success/40';
  if (v >= 5) return 'text-port-warning border-port-warning/40';
  return 'text-port-error border-port-error/40';
};
