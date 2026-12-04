export function urgencyColor(urgency) {
  if (urgency == null) return 'text-gray-500';
  if (urgency >= 0.7) return 'text-port-error';
  if (urgency >= 0.4) return 'text-port-warning';
  return 'text-port-success';
}
