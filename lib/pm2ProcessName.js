// Validate PM2 process names passed as positional CLI arguments by the API and Autofixer.
//
// A leading hyphen would be interpreted as a PM2 option. The API schema and sidecar share the
// same validation rule.

export const PM2_PROCESS_NAME_MAX = 120;
export const PM2_PROCESS_NAME_RE = /^[A-Za-z0-9_][A-Za-z0-9._-]*$/;

export const isPm2ProcessName = (value) => typeof value === 'string'
  && value.length <= PM2_PROCESS_NAME_MAX && PM2_PROCESS_NAME_RE.test(value);
