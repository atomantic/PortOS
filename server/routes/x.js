import { emitToOperatorsOn } from '../services/socketIo.js';
import { Router } from '../lib/http/index.js';
import { asyncHandler, ServerError } from '../lib/errorHandler.js';
import { validateRequest } from '../lib/validateRequest.js';
import { emptyQuerySchema } from '../lib/queryValidation.js';
import { X_SAVED_SIGNALS_VERSION } from '../lib/xSavedPosts.js';
import {
  xAccountSchema, xAccountUpdateSchema, xDraftCreateSchema, xDraftLinkSchema, xDraftUpdateSchema,
  xHandoffSchema, xIdSchema, xObservationSchema, xReviewSchema,
  xSavedActionSchema, xSavedAddSchema, xSavedListQuerySchema, xSavedRemoteIdSchema, xSavedStudyIdSchema, xSavedStudyResultSchema,
  xSavedUpdateSchema, xSavedWatchSchema,
} from '../lib/xValidation.js';
import * as x from '../services/x.js';
import { signInTabPath } from '../services/browser/signInTab.js';
import { addManualObservation } from '../services/x/ageMetrics.js';
import * as xSaved from '../services/xSaved.js';

const router = Router();
const requireId = (value, label = 'ID') => {
  if (!xIdSchema.safeParse(value).success) throw new ServerError(`Invalid ${label}`, { status: 400 });
};
const requireAccount = async (id) => {
  if (!(await x.getAccount(id))) throw new ServerError('X account not found', { status: 404 });
};
// A read the user started links the tab to sign in on. A scheduled one opens no tab.
const linkSignIn = async (err) => {
  if (err?.code !== 'X_LOGIN_REQUIRED') throw err;
  const livePath = await signInTabPath('https://x.com/i/flow/login');
  throw new ServerError(err.message, { status: 409, code: err.code, context: { livePath } });
};
const emitChanged = (req, accountId) => emitToOperatorsOn(req.app.get('io'), 'x:changed', { accountId });

router.get('/accounts', asyncHandler(async (_req, res) => res.json({ accounts: await x.listAccounts() })));

router.post('/accounts', asyncHandler(async (req, res) => {
  const account = await x.createAccount(validateRequest(xAccountSchema, req.body));
  emitChanged(req, account.id);
  res.status(201).json(account);
}));

router.patch('/accounts/:id', asyncHandler(async (req, res) => {
  requireId(req.params.id, 'account ID');
  const account = await x.updateAccount(req.params.id, validateRequest(xAccountUpdateSchema, req.body));
  if (!account) throw new ServerError('X account not found', { status: 404 });
  emitChanged(req, account.id);
  res.json(account);
}));

router.delete('/accounts/:id', asyncHandler(async (req, res) => {
  requireId(req.params.id, 'account ID');
  if (!await x.deleteAccount(req.params.id)) throw new ServerError('X account not found', { status: 404 });
  emitChanged(req, req.params.id);
  res.status(204).send();
}));

// Sync and destination open execute CDP browser automation or handoffs on the host;
// draft review authorizes a public post and compose open launches the CDP compose
// view. All four require operator authority via the central host-control gate.
router.post('/accounts/:id/sync', asyncHandler(async (req, res) => {
  requireId(req.params.id, 'account ID');
  const result = await x.syncAccount(req.params.id).catch(linkSignIn);
  if (!result) throw new ServerError('X account not found', { status: 404 });
  emitChanged(req, req.params.id);
  res.json(result);
}));

router.post('/accounts/:id/open', asyncHandler(async (req, res) => {
  requireId(req.params.id, 'account ID');
  const { kind } = validateRequest(xHandoffSchema, req.body);
  const result = await x.openAccountDestination(req.params.id, kind);
  if (!result) throw new ServerError('X account not found', { status: 404 });
  res.json(result);
}));

router.get('/accounts/:id/posts', asyncHandler(async (req, res) => {
  requireId(req.params.id, 'account ID');
  await requireAccount(req.params.id);
  res.json({ posts: await x.listPosts(req.params.id) });
}));

router.get('/accounts/:id/growth', asyncHandler(async (req, res) => {
  requireId(req.params.id, 'account ID');
  validateRequest(emptyQuerySchema, req.query);
  await requireAccount(req.params.id);
  res.json(await x.getAccountGrowth(req.params.id));
}));

router.post('/accounts/:id/growth/observations', asyncHandler(async (req, res) => {
  requireId(req.params.id, 'account ID');
  validateRequest(emptyQuerySchema, req.query);
  const input = validateRequest(xObservationSchema, req.body);
  await requireAccount(req.params.id);
  const observation = await addManualObservation(req.params.id, input);
  emitChanged(req, req.params.id);
  res.status(201).json(observation);
}));

// Saved posts (the owner's likes and bookmarks). The check drives the signed-in
// managed browser, refresh reads public previews, and actions download media or
// queue CoS work. All are host-control writes. The service emits
// `x:changed` itself, so scheduled checks reach open pages too.
// Prompts mark even password-free requests. Session labels also cover
// delegated clients, and the bearer header covers older queued prompts.
const savedAgent = req => ['agent', 'agent-key'].includes(req.portosAuthContext?.sessionLabel)
  || Boolean(req.get('authorization')) || req.get('x-portos-saved-agent') === '1';

// A refresh can change the preview between an action and its RETURNING row.
async function savedResponse(req, value) {
  if (!savedAgent(req)) return value;
  if (value.post) return { ...value, post: await xSaved.requireScreenedSavedPost(value.post) };
  return xSaved.requireScreenedSavedPost(value);
}

const requireSaved = (req) => {
  requireId(req.params.id, 'account ID');
  if (req.params.remoteId !== undefined && !xSavedRemoteIdSchema.safeParse(req.params.remoteId).success) {
    throw new ServerError('Invalid X post ID', { status: 400 });
  }
};

router.get('/accounts/:id/saved', asyncHandler(async (req, res) => {
  requireSaved(req);
  const filters = validateRequest(xSavedListQuerySchema, req.query);
  const agent = savedAgent(req);
  // Counts and IDs are sensitive too: filtering private operator annotations
  // would disclose them even if the response body strips the field.
  if (agent && (filters.reference !== undefined || filters.ageBand !== undefined || filters.minRatio !== undefined)) {
    throw new ServerError('Only the operator can filter creator references', { status: 403 });
  }
  const [watch, page] = await Promise.all([xSaved.getSavedWatch(req.params.id), xSaved.listSavedPostPage(req.params.id, filters, { agent })]);
  res.json({ watch, ...page, signalsVersion: X_SAVED_SIGNALS_VERSION });
}));

router.put('/accounts/:id/saved/watch', asyncHandler(async (req, res) => {
  requireSaved(req);
  const watch = await xSaved.updateSavedWatch(req.params.id, validateRequest(xSavedWatchSchema, req.body ?? {}));
  res.json(watch);
}));

router.post('/accounts/:id/saved/check', asyncHandler(async (req, res) => {
  requireSaved(req);
  const result = await xSaved.checkSavedPosts(req.params.id, { trigger: 'manual' }).catch(linkSignIn);
  res.json(result);
}));

router.post('/accounts/:id/saved', asyncHandler(async (req, res) => {
  requireSaved(req);
  const post = await xSaved.addSavedPost(req.params.id, validateRequest(xSavedAddSchema, req.body).url);
  res.status(201).json(await savedResponse(req, post));
}));

router.patch('/accounts/:id/saved/:remoteId', asyncHandler(async (req, res) => {
  requireSaved(req);
  const post = await xSaved.updateSavedPost(req.params.id, req.params.remoteId, validateRequest(xSavedUpdateSchema, req.body ?? {}), {
    actor: savedAgent(req) ? 'agent' : 'operator',
  });
  res.json(await savedResponse(req, post));
}));

router.post('/accounts/:id/saved/:remoteId/refresh', asyncHandler(async (req, res) => {
  requireSaved(req);
  validateRequest(emptyQuerySchema, req.query);
  validateRequest(emptyQuerySchema, req.body ?? {});
  res.json(await savedResponse(req, await xSaved.refreshSavedPost(req.params.id, req.params.remoteId)));
}));

router.post('/accounts/:id/saved/:remoteId/actions', asyncHandler(async (req, res) => {
  requireSaved(req);
  const input = validateRequest(xSavedActionSchema, req.body);
  const result = await xSaved.runSavedPostAction(req.params.id, req.params.remoteId, input, {
    actor: savedAgent(req) ? 'agent' : 'operator',
  });
  res.json(await savedResponse(req, result));
}));

// The style-study agent reports its reusable prompt and test render here; the
// study finishes when its CoS task completes.
router.post('/accounts/:id/saved/:remoteId/style-studies/:studyId/result', asyncHandler(async (req, res) => {
  requireSaved(req);
  if (!xSavedStudyIdSchema.safeParse(req.params.studyId).success) throw new ServerError('Invalid style study ID', { status: 400 });
  const result = await xSaved.reportStyleStudyResult(req.params.id, req.params.remoteId, req.params.studyId,
    validateRequest(xSavedStudyResultSchema, req.body));
  res.json(await savedResponse(req, result));
}));

router.get('/accounts/:id/drafts', asyncHandler(async (req, res) => {
  requireId(req.params.id, 'account ID');
  await requireAccount(req.params.id);
  res.json({ drafts: await x.listDrafts(req.params.id) });
}));

router.post('/drafts', asyncHandler(async (req, res) => {
  const input = validateRequest(xDraftCreateSchema, req.body);
  const releaseId = req.get('x-portos-release-id');
  const expectedRender = req.get('x-portos-release-render');
  const release = releaseId ? await (await import('../services/mediaPublish/filmCanonical.js')).reserveFilmReleaseRequest(releaseId, expectedRender) : () => {};
  try {
    if (releaseId && input.attachments?.some(asset => asset.kind === 'video' && asset.ref !== expectedRender)) {
      throw new ServerError('The campaign draft video does not match the selected Film render.', { status: 409 });
    }
    const draft = await x.createDraft(input);
    emitChanged(req, draft.accountId);
    res.status(201).json(draft);
  } finally { release(); }
}));

router.patch('/drafts/:id', asyncHandler(async (req, res) => {
  requireId(req.params.id, 'draft ID');
  const draft = await x.updateDraft(req.params.id, validateRequest(xDraftUpdateSchema, req.body ?? {}));
  if (!draft) throw new ServerError('Only saved or rejected X drafts can be edited', { status: 409 });
  emitChanged(req, draft.accountId);
  res.json(draft);
}));

router.patch('/drafts/:id/link', asyncHandler(async (req, res) => {
  requireId(req.params.id, 'draft ID');
  const { publishedRemoteId } = validateRequest(xDraftLinkSchema, req.body ?? {});
  const draft = await x.linkDraftToPost(req.params.id, publishedRemoteId);
  emitChanged(req, draft.accountId);
  res.json(draft);
}));

router.delete('/drafts/:id', asyncHandler(async (req, res) => {
  requireId(req.params.id, 'draft ID');
  const accountId = await x.deleteDraft(req.params.id);
  if (!accountId) throw new ServerError('X draft not found', { status: 404 });
  emitChanged(req, accountId);
  res.status(204).send();
}));

router.post('/drafts/:id/review', asyncHandler(async (req, res) => {
  requireId(req.params.id, 'draft ID');
  const { state, reviewNote } = validateRequest(xReviewSchema, req.body);
  const draft = await x.reviewDraft(req.params.id, state, reviewNote);
  if (!draft) throw new ServerError('X draft is not in a reviewable state', { status: 409 });
  emitChanged(req, draft.accountId);
  res.json(draft);
}));

router.post('/drafts/:id/open', asyncHandler(async (req, res) => {
  requireId(req.params.id, 'draft ID');
  const draft = await x.openApprovedDraft(req.params.id);
  if (!draft) throw new ServerError('X draft is not approved or was already opened', { status: 409 });
  emitChanged(req, draft.accountId);
  res.json(draft);
}));

export default router;
