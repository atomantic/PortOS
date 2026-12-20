/** Managed app, provider and Git HTTP operation contracts. */

import {
  gitBranchBodySchema, gitBranchComparisonBodySchema, gitCleanupMergedBodySchema, gitCommitBodySchema,
  gitDeleteBranchBodySchema, gitDiffBodySchema, gitOptionalBranchBodySchema, gitPathBodySchema,
  gitRemoteBranchesBodySchema, gitStageBodySchema,
} from '../gitValidation.js';
import {
  appDetailResponse, appListResponse, appRecord, providerListResponse, providerRecord, providerSamplesResponse,
} from './responseSchemas.js';
import { jsonBody, notFound, summarized, validationFailure } from './shared.js';

const appNotFound = notFound('App not found');
const protectedApp = { 403: { description: 'The PortOS baseline app cannot be changed this way', 'x-portos-error-codes': ['PROTECTED'] } };
const providerNotFound = { 404: { description: 'Provider not found' } };

const gitWriteOperation = (summary, schema, refusalCodes) => ({
  post: {
    summary,
    requestBody: jsonBody(schema),
    responses: {
      200: { description: 'Git operation result' },
      400: { description: 'Invalid request body', 'x-portos-error-codes': ['VALIDATION_ERROR'] },
      ...(refusalCodes && { 409: { description: 'Git refused the operation', 'x-portos-error-codes': refusalCodes } }),
    },
  },
});

export const SOFTWARE_API_CONTRACTS = {
  '/api/apps': {
    get: summarized('List managed apps', 'Apps with PM2 status; view=nav and view=probe return smaller projections and a caller without host control gets no paths or commands', {
      schema: appListResponse,
      errors: validationFailure('Invalid query'),
    }),
    post: summarized('Register a managed app', 'The created app', { status: 201, schema: appRecord, errors: validationFailure('Invalid app') }),
  },
  '/api/apps/:id': {
    get: summarized('Read a managed app', 'The app with derived ports, process status, version and script flags', { schema: appDetailResponse, errors: appNotFound }),
    put: summarized('Update a managed app', 'The updated app', {
      schema: appRecord,
      errors: {
        ...validationFailure('Invalid update'), ...appNotFound,
        422: { description: 'A port change collides, cannot be persisted, or the lifecycle is unsupported', 'x-portos-error-codes': ['PORT_COLLISION', 'PORT_NOT_PERSISTABLE', 'APP_LIFECYCLE_UNSUPPORTED'] },
      },
    }),
    delete: summarized('Remove an app registration', 'No content; the repository is never deleted', {
      status: 204,
      errors: {
        ...appNotFound, ...protectedApp,
        409: { description: 'Worktrees remain; acknowledge them to remove anyway', 'x-portos-error-codes': ['APP_REMOVAL_WORKTREES_PENDING'] },
      },
    }),
  },
  '/api/apps/:id/archive': {
    post: summarized('Archive an app', 'The archived app, excluded from CoS tasks', { schema: appRecord, errors: { ...appNotFound, ...protectedApp } }),
  },
  '/api/apps/:id/unarchive': {
    post: summarized('Unarchive an app', 'The restored app', { schema: appRecord, errors: appNotFound }),
  },
  '/api/providers': {
    get: summarized('List AI providers', 'Providers with derived readiness, scoped models and redacted secrets, plus the active provider id', { schema: providerListResponse }),
  },
  '/api/providers/active': {
    get: summarized('Read the active provider', 'The active provider with redacted secrets; the body is JSON null when none is configured', { schema: providerRecord.nullable() }),
    put: summarized('Set the active provider', 'The newly active provider', { schema: providerRecord, errors: { ...validationFailure('Invalid body'), ...providerNotFound } }),
  },
  '/api/providers/samples': {
    get: summarized('List sample providers', 'Shipped provider templates with redacted secrets', { schema: providerSamplesResponse }),
  },
  '/api/providers/:id': {
    get: summarized('Read a provider', 'The provider with redacted secrets', { schema: providerRecord, errors: providerNotFound }),
    put: summarized('Update a provider', 'The updated provider with redacted secrets', { schema: providerRecord, errors: { ...validationFailure('Invalid provider'), ...providerNotFound } }),
  },
  '/api/git/status': gitWriteOperation('Read git status for a path', gitPathBodySchema),
  '/api/git/diff': gitWriteOperation('Read the working-tree or staged diff', gitDiffBodySchema),
  '/api/git/stage': gitWriteOperation('Stage files', gitStageBodySchema),
  '/api/git/unstage': gitWriteOperation('Unstage files', gitStageBodySchema, ['GIT_UNSTAGE_FAILED']),
  '/api/git/commit': gitWriteOperation('Create a commit', gitCommitBodySchema),
  '/api/git/update-branches': gitWriteOperation('Fetch and merge the latest dev and main', gitPathBodySchema),
  '/api/git/branch-comparison': gitWriteOperation('Compare two branches', gitBranchComparisonBodySchema),
  '/api/git/push': gitWriteOperation('Push to origin', gitOptionalBranchBodySchema),
  '/api/git/push-all': gitWriteOperation('Push every branch with unpushed commits', gitPathBodySchema),
  '/api/git/info': gitWriteOperation('Read full git info for a path', gitPathBodySchema),
  '/api/git/branches': gitWriteOperation('List local branches', gitPathBodySchema),
  '/api/git/checkout': gitWriteOperation('Switch to a branch', gitBranchBodySchema),
  '/api/git/sync': gitWriteOperation('Pull then push a branch', gitOptionalBranchBodySchema),
  '/api/git/remote-branches': gitWriteOperation('List remote branches with merge status', gitRemoteBranchesBodySchema),
  '/api/git/merge': gitWriteOperation('Merge a branch into the current branch', gitBranchBodySchema),
  '/api/git/checkout-remote': gitWriteOperation('Check out a remote branch locally', gitBranchBodySchema),
  '/api/git/reset-to-default': gitWriteOperation("Discard local changes and match origin's default branch", gitPathBodySchema, ['AGENT_RUNNING', 'GIT_RESET_FAILED']),
  '/api/git/cleanup-merged': gitWriteOperation('Delete merged branches and their worktrees', gitCleanupMergedBodySchema),
  '/api/git/delete-branch': {
    post: {
      summary: 'Delete a Git branch locally, remotely, or both',
      requestBody: jsonBody(gitDeleteBranchBodySchema),
      responses: {
        200: { description: 'Branch deletion result' },
        400: { description: 'Invalid branch deletion request', 'x-portos-error-codes': ['VALIDATION_ERROR'] },
        409: { description: 'Branch deletion refused by a safety guard', 'x-portos-error-codes': ['PROTECTED_BRANCH', 'CURRENT_BRANCH', 'WORKTREE_BRANCH', 'AGENT_BRANCH', 'BRANCH_OWNER_HELD', 'BRANCH_HEAD_CHANGED'] },
      },
    },
  },
};
