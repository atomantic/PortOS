/** The message text of an Error, rejection value or string, as the Persistent Mind error classifiers read it. */

export function errorText(errorOrMessage) {
  if (typeof errorOrMessage === 'string') return errorOrMessage;
  return String(errorOrMessage?.message || errorOrMessage || '');
}
