/** Converts an instant to the value of a `datetime-local` input in the browser's local time. Absent or invalid values give ''. */
import { localDateKey } from './formatters';

/**
 * `value` is anything `new Date` accepts (ISO string, epoch ms or Date). Absence means null, undefined or '';
 * other falsy values such as 0 are real epoch instants. Pass `{ seconds: true }` for `step="1"` inputs.
 */
export function toDateTimeInput(value, { seconds = false } = {}) {
  if (value == null || value === '') return '';
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return '';
  const clock = [date.getHours(), date.getMinutes(), ...(seconds ? [date.getSeconds()] : [])]
    .map(part => String(part).padStart(2, '0'))
    .join(':');
  return `${localDateKey(date)}T${clock}`;
}
