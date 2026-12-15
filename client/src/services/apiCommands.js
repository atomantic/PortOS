/**
 * CLI command dispatch.
 */

import { request } from './apiCore.js';

// Commands
export const executeCommand = (command, workspacePath, options = {}) => request('/commands/execute', {
  method: 'POST',
  body: JSON.stringify({ command, workspacePath }),
  ...options
});
export const stopCommand = (id, options) => request(`/commands/${encodeURIComponent(id)}/stop`, { method: 'POST', ...options });
export const getAllowedCommands = (options = {}) => request('/commands/allowed', options);
export const getProcessesList = ({ appId, ...options } = {}) => request(
  `/commands/processes${appId ? `?${new URLSearchParams({ appId })}` : ''}`, options
);

export const applyProcessAction = (name, action, appId) => request(`/commands/processes/${encodeURIComponent(name)}/action`, {
  method: 'POST', body: JSON.stringify({ action, appId })
});

// Fetch the recent tail of a PM2 process's system log. Returns
// `{ processName, lines, logs }` where `logs` is the raw multi-line text.
// (The PM2 process *list* comes from the existing `getProcessesList` wrapper.)
export const getProcessLogs = (processName, lines = 200, options) =>
  request(`/logs/${encodeURIComponent(processName)}?${new URLSearchParams({ lines })}`, options);
