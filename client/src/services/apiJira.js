/**
 * JIRA instances, boards, sprint tickets, transitions, and status-report API wrappers.
 */

import { request } from './apiCore.js';

export const getJiraInstances = (options) => request('/jira/instances', options);
export const getJiraProjects = (instanceId, options) => request(`/jira/instances/${encodeURIComponent(instanceId)}/projects`, options);
export const getJiraBoards = (instanceId, projectKey, options) =>
  request(`/jira/instances/${encodeURIComponent(instanceId)}/projects/${encodeURIComponent(projectKey)}/boards`, options);
export const getJiraBoardSprints = (instanceId, boardId, options) =>
  request(`/jira/instances/${encodeURIComponent(instanceId)}/boards/${encodeURIComponent(boardId)}/sprints`, options);
export const searchJiraEpics = (instanceId, projectKey, query, options) =>
  request(`/jira/instances/${encodeURIComponent(instanceId)}/projects/${encodeURIComponent(projectKey)}/epics?q=${encodeURIComponent(query || '')}`, options);
export const getJiraIssue = (instanceId, issueKey, options) =>
  request(`/jira/instances/${encodeURIComponent(instanceId)}/issues/${encodeURIComponent(issueKey)}`, options);
export const getMySprintTickets = (instanceId, projectKey, options) => request(`/jira/instances/${encodeURIComponent(instanceId)}/my-sprint-tickets/${encodeURIComponent(projectKey)}`, options);
export const getJiraBoardColumns = (instanceId, projectKey, boardId, options) =>
  request(`/jira/instances/${encodeURIComponent(instanceId)}/board-columns/${encodeURIComponent(projectKey)}${boardId ? `?boardId=${encodeURIComponent(boardId)}` : ''}`, options);
export const getJiraTicketTransitions = (instanceId, ticketId, options) => request(`/jira/instances/${encodeURIComponent(instanceId)}/tickets/${encodeURIComponent(ticketId)}/transitions`, options);
export const transitionJiraTicket = (instanceId, ticketId, transitionId, options) => request(`/jira/instances/${encodeURIComponent(instanceId)}/tickets/${encodeURIComponent(ticketId)}/transition`, {
  method: 'POST',
  body: JSON.stringify({ transitionId }),
  ...options
});

// JIRA Status Reports
export const getJiraReports = (options) => request('/jira/reports', options);
export const generateJiraReport = (appId, options = {}) => request('/jira/reports/generate', {
  method: 'POST',
  body: JSON.stringify(appId ? { appId } : {}),
  ...options
});
export const getJiraReport = (appId, date, options) => request(`/jira/reports/${encodeURIComponent(appId)}/${encodeURIComponent(date)}`, options);
