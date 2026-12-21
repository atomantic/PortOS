/**
 * HTML Pages bench API: installed models to pick from, queueing runs of the fixed creative brief, reading, resuming or deleting stored runs, each page as a file, and custom benchmark tasks.
 */

import { API_BASE, request } from './apiCore.js';

export const listHtmlPageModels = (options) => request('/html-pages/models', options);

// Summaries without the generated HTML; `getHtmlPageRun` returns one run's pages.
export const listHtmlPageRuns = (options) => request('/html-pages/runs', options);

export const getHtmlPageRun = (id, options) => request(`/html-pages/runs/${encodeURIComponent(id)}`, options);

// One run without its generated HTML, prompts and plans, for live progress reads.
export const getHtmlPageRunSummary = (id, options) => request(`/html-pages/runs/${encodeURIComponent(id)}?view=summary`, options);

export const startHtmlPageRuns = (payload, options) =>
  request('/html-pages/runs', { method: 'POST', body: JSON.stringify(payload), ...options });

// Re-queues a failed run from its first unfinished page.
export const resumeHtmlPageRun = (id, options) =>
  request(`/html-pages/runs/${encodeURIComponent(id)}/resume`, { method: 'POST', ...options });

export const deleteHtmlPageRun = (id, options) =>
  request(`/html-pages/runs/${encodeURIComponent(id)}`, { method: 'DELETE', ...options });

// One stored page as a file under data/html-pages: a URL for a plain download link, and the file's absolute path on the server machine.
export const htmlPageFileUrl = (id, index) => `${API_BASE}/html-pages/runs/${encodeURIComponent(id)}/pages/${encodeURIComponent(index)}/file`;

export const getHtmlPageFilePath = (id, index, options) =>
  request(`/html-pages/runs/${encodeURIComponent(id)}/pages/${encodeURIComponent(index)}/path`, options);

// The person's own benchmark tasks (story challenges), saved beside the built-in ones.
export const listHtmlStoryTasks = (options) => request('/html-pages/tasks', options);

export const createHtmlStoryTask = (task, options) =>
  request('/html-pages/tasks', { method: 'POST', body: JSON.stringify(task), ...options });

export const updateHtmlStoryTask = (id, task, options) =>
  request(`/html-pages/tasks/${encodeURIComponent(id)}`, { method: 'PUT', body: JSON.stringify(task), ...options });

export const deleteHtmlStoryTask = (id, options) =>
  request(`/html-pages/tasks/${encodeURIComponent(id)}`, { method: 'DELETE', ...options });
