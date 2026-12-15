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
