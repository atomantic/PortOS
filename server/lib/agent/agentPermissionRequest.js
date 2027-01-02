/**
 * Describe a provider's structured permission request: what it asks for, how risky it is, and what an operator should weigh.
 *
 * Pure and provider-neutral. The advice explains; it never decides. `operatorCanAllow` is false only
 * when the request cannot be shown to the operator in full, so nobody approves something they cannot see.
 */

import { createHash } from 'node:crypto';
import { isAbsolute, resolve } from 'node:path';
import { isPathInsideDir } from '../pathSafety.js';
import { scrubSecretTokens } from '../secretText.js';
import { DECLINE_FILE_EDIT_EXCEPTION } from './agentDeclineException.js';

// How long a live request waits for the operator. The provider process, its lane and its checkout stay
// occupied for this long, so it is bounded; afterwards the request is declined and the TASK carries the hold.
export const PERMISSION_LIVE_WINDOW_MS = 10 * 60_000;
// The hook checks in every couple of seconds. Silence this long means nobody is left to receive an answer.
export const PERMISSION_STALE_MS = 20_000;
// Unanswered or denied requests one run may raise before further ones are declined without waiting.
export const PERMISSION_MAX_UNAPPROVED = 8;

export const UNRESOLVED_PERMISSION_STATUSES = Object.freeze(['denied', 'expired', 'lapsed']);

// The provider asks these through the same channel, but they choose between plans. They grant nothing.
const PLANNING_TOOLS = new Set(['AskUserQuestion', 'ExitPlanMode']);
const FILE_TOOLS = new Set(['Read', 'Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'Glob', 'Grep', 'LS']);
const KNOWN_TOOLS = new Set([...FILE_TOOLS, 'Bash', 'WebFetch', 'WebSearch']);
// File bodies may be clipped for display: the target path is what the permission covers.
const CLIPPABLE_FIELDS = new Set(['content', 'old_string', 'new_string', 'new_source', 'edits']);
const MAX_OPERATION_CHARS = 4000;

const ASSIGNED_SECRET = /\b([\w-]*(?:password|passwd|secret|token|api[-_]?key)[\w-]*\s*[=:]\s*)(?:"[^"]*"|'[^']*'|[^\s"',;]+)/gi;
export const redactPermissionText = (text) => scrubSecretTokens(text).replace(ASSIGNED_SECRET, '$1[REDACTED]');

const RISKS = [
  {
    id: 'credentials', label: 'Credentials or private keys',
    pattern: /\.ssh\b|\.aws\b|\.gnupg\b|\.netrc\b|\.env\b|keychain|credential|password|secret|api[-_]?key|\btoken\b|auth\.json|\bgh\s+auth\b|\bsecurity\s+find-/i,
    impact: 'It can read or change credentials, which would let the run act beyond this task.',
  },
  {
    id: 'privilege', label: 'Permissions or host security settings',
    pattern: /\bsudo\b|\bchmod\b|\bchown\b|\blaunchctl\b|\bcrontab\b|\.claude\/(?:settings|hooks)|\.git\/hooks|--dangerously|--no-verify|\bcsrutil\b|\bspctl\b/i,
    impact: 'It can widen what this or later runs are allowed to do on this machine.',
  },
  {
    id: 'destructive', label: 'Deletion or history rewrite',
    pattern: /\brm\s+(?:-\w+\s+)*|\brmdir\b|\bunlink\b|\bshred\b|\bmkfs\b|\bdd\s+if=|\bfind\b.*-delete|\bgit\s+(?:reset\s+--hard|clean\b|push\b.*(?:--force|-f\b|--delete)|branch\s+-D)|\bdrop\s+(?:table|database)\b|\btruncate\b|\b(?:pkill|killall|kill)\b|\bpm2\s+(?:delete|kill)\b/i,
    impact: 'It can delete data, stop processes or rewrite history. That may not be recoverable.',
  },
  {
    id: 'external', label: 'Network or publication',
    pattern: /\b(?:curl|wget|ssh|scp|rsync|nc)\b|\bgit\s+push\b|\bgh\s+\w+|\bglab\s+\w+|\b(?:npm|pnpm|yarn)\s+publish\b|https?:\/\//i,
    impact: 'It contacts another system and may send data off this machine.',
  },
];

const digest = (...parts) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');

export const hashPermissionChannel = (secret) => createHash('sha256').update(String(secret)).digest('hex');

function describeOperation(toolName, toolInput) {
  if (toolName === 'Bash' && typeof toolInput.command === 'string') return toolInput.command;
  const path = toolInput.file_path ?? toolInput.notebook_path ?? toolInput.path;
  if (FILE_TOOLS.has(toolName) && typeof path === 'string') return `${toolName} ${path}`;
  return `${toolName} ${JSON.stringify(toolInput)}`;
}

function outsideWorktree(toolName, toolInput, { cwd, worktreePath }) {
  if (!FILE_TOOLS.has(toolName) || !worktreePath) return false;
  const path = toolInput.file_path ?? toolInput.notebook_path ?? toolInput.path;
  if (typeof path !== 'string' || !path) return false;
  const target = isAbsolute(path) ? path : resolve(cwd || worktreePath, path);
  return !isPathInsideDir(worktreePath, target);
}

function advise({ toolName, risks, outside, fullyShown, statedReason }) {
  const held = risks.some(risk => ['credentials', 'privilege', 'destructive'].includes(risk.id));
  const unknown = !KNOWN_TOOLS.has(toolName);
  const impact = risks.map(risk => risk.impact);
  if (outside) impact.push('It reaches outside this run\'s checkout.');
  if (unknown) impact.push(`PortOS does not recognise the tool "${toolName}", so its full effect is unknown.`);
  if (!impact.length) impact.push('No specific risk was recognised. That is not proof that the operation is safe.');
  return {
    risks: [...risks.map(({ id, label }) => ({ id, label })), ...(outside ? [{ id: 'outside-checkout', label: 'Outside the checkout' }] : []),
      ...(unknown ? [{ id: 'unknown-tool', label: 'Unrecognised tool' }] : [])],
    impact: impact.join(' '),
    necessity: statedReason
      ? `The run described it as: "${statedReason}". PortOS has not verified that the task needs it.`
      : 'The run gave no reason. PortOS has not verified that the task needs it.',
    alternatives: 'Deny it and the run continues with work it is already allowed to do, then reports what is still blocked.',
    recommendation: !fullyShown
      ? 'Deny. The operation is too long to show in full.'
      : held || outside || unknown
        ? 'Deny unless you recognise this exact operation and know the task needs it.'
        : 'Allow once only if this exact operation matches the task.',
  };
}

/**
 * @param {{ toolName: string, toolInput: object, clippedFields?: string[], inputHash: string, cwd?: string,
 *   worktreePath?: string, sessionId: string, promptId?: string }} request
 */
export function describePermissionRequest(request) {
  const { toolName, toolInput, clippedFields = [], inputHash, cwd = null, worktreePath = null, sessionId, promptId = null } = request;
  const kind = PLANNING_TOOLS.has(toolName) ? 'planning-choice' : 'permission';
  const raw = describeOperation(toolName, toolInput);
  const operation = redactPermissionText(raw);
  const fullyShown = operation.length <= MAX_OPERATION_CHARS && clippedFields.every(field => CLIPPABLE_FIELDS.has(field));
  const risks = RISKS.filter(risk => risk.pattern.test(raw));
  const outside = outsideWorktree(toolName, toolInput, { cwd, worktreePath });
  const statedReason = typeof toolInput.description === 'string' ? redactPermissionText(toolInput.description).slice(0, 300) : '';
  return {
    kind,
    toolName,
    operation: operation.slice(0, MAX_OPERATION_CHARS),
    redacted: operation !== raw,
    operatorCanAllow: kind === 'permission' && fullyShown,
    // The operation alone: recognises the same refused call when a run raises it again.
    operationHash: digest(toolName, inputHash, cwd),
    // The exact live item: an operator's decision is bound to this and to nothing else.
    fingerprint: digest(toolName, inputHash, cwd, sessionId, promptId),
    advice: kind === 'permission' ? advise({ toolName, risks, outside, fullyShown, statedReason }) : null,
  };
}

/** Whether a live provider process is still waiting for this record's answer. */
export function isLivePermissionRequest(record, now = Date.now()) {
  return record?.status === 'pending' && now < Date.parse(record.expiresAt) && now - Date.parse(record.lastSeenAt) < PERMISSION_STALE_MS;
}

const STAY_DECLINED = 'Do not retry it, use another tool or provider to carry it out, or widen permissions.';
const KEEP_WORKING = 'Continue independent work the task already allows. If an essential step needs it, preserve your work and report the blocker in the completion sentinel. Never report unfinished work as complete.';
const KEEP_GOING = `${STAY_DECLINED} ${KEEP_WORKING}`;
const KEEP_GOING_NOT_DENIED = `${STAY_DECLINED} ${DECLINE_FILE_EDIT_EXCEPTION} ${KEEP_WORKING}`;
// `denied` is the operator's own answer, and `repeated` can follow it: neither offers the exception.
const DECLINED = {
  denied: `The operator denied this exact operation. ${KEEP_GOING}`,
  expired: `No operator answered in time, so PortOS declined this operation automatically. That is not an operator decision. ${KEEP_GOING_NOT_DENIED}`,
  lapsed: `This permission request is no longer valid, so PortOS declined it. ${KEEP_GOING_NOT_DENIED}`,
  applied: `This one-time permission was already used. ${KEEP_GOING_NOT_DENIED}`,
  repeated: `This operation was already declined in this run. ${KEEP_GOING}`,
  limit: `This run has reached its limit of declined permission requests, so PortOS declined this one without asking. ${KEEP_GOING_NOT_DENIED}`,
  'planning-choice': 'Nobody is present to answer. This is a planning choice, not a permission grant. Choose the best option within the authority your task already gives you, state the assumption in your summary and continue. If it confirms a workflow step your task already authorizes, proceed with that step. If every option needs authority you do not have, report the blocker instead.',
};

export const permissionDenial = (reason) => ({ behavior: 'deny', message: DECLINED[reason] || DECLINED.lapsed });
