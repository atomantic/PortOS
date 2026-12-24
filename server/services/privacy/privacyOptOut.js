/**
 * Data-broker opt-out AUTOMATION engine (issue #2145, epic #2138).
 *
 * Drives broker CASES (privacyBrokers.js ledger) through removal on top of the
 * Phase 5 scan/case backbone. Two submission lanes + a verification loop + a
 * human-task digest + a user-configured recheck schedule (privacyRecheckScheduler.js):
 *
 *   - Web-form lane  → queues a human task (no unattended submission).
 *     PortOS never submits a web form for the operator: it surfaces the prepared
 *     request + playbook as a `human_task_queued` digest item. `blocked` comes
 *     from scan verdicts (anti-bot walls), which are NEVER defeated.
 *   - Email lane     → renders a CCPA/CPRA/GDPR/generic rights-request template,
 *     recipient LOCKED to the broker record's declared address, into the
 *     messages drafts queue. The settings toggle
 *     `privacy.recheck.autoApproveOptOutEmails` (default false) only pre-approves
 *     the draft; sending stays a human step in Comms.
 *   - Verification   → scans the synced Gmail inbox for broker confirmation
 *     mail, anti-phishing scores it (link domain must match the broker's own
 *     domains) before advancing `submitted → verification_pending`, and a
 *     verifying re-scan (not the confirmation page) is the ONLY path to
 *     `confirmed_removed`.
 *
 * HARD GUARDRAILS (autonomy never overrides — mirrors unbroker):
 *   - NO CONSENT, NO ACTION. `runOptOutPass` / `runVerificationPass` refuse to
 *     act for a subject without an ACTIVE `broker_optout` grant
 *     (privacySubjects.assertSubjectConsent, #3658/#8332) — neither the
 *     local-only `pii_vault` grant nor the read-only `broker_scan` grant
 *     unlocks a submission or its verification probes. Like the disclosure
 *     allowlist below, the guard lives in the SERVICE — a scheduled recheck, a
 *     direct API call, or a future agent path is refused exactly like a hidden
 *     UI button would be.
 *   - Disclosure is limited to the FIXED allowlist ∩ the broker's declared
 *     disclosure_fields. The engine refuses to emit anything outside
 *     {full_name,email,phone,city,state,dob,listing_url} regardless of what a
 *     form asks. SSN / passport / financial values can never reach a broker
 *     (they are never scan-eligible, so they never enter the payload).
 *   - No CAPTCHA / anti-bot bypass. Hard challenges → `blocked` → digest.
 *   - If a form demands more than planned mid-flow → the case goes to the digest,
 *     the engine never decides to disclose extra PII.
 *
 * AI-PROVIDER POLICY: nothing here runs at boot. `runOptOutPass()` executes ONLY
 * from a user-triggered route or a user-created cron. No LLM calls in v1 (the
 * lanes are template + heuristic driven).
 */

import { join } from 'node:path';
import { readFile } from 'node:fs/promises';
import { PATHS } from '../../lib/fileUtils.js';
import {
  listBrokers, getBroker, listBrokerCases, transitionCase,
} from './privacyBrokers.js';
import { listScanEligibleValues } from './privacyVault.js';
import { recoverMissingOptOutDrafts } from './privacyDraftErasure.js';
import { buildSearchVectors, probeBroker, onBrokerFetchFailure } from './privacyScan.js';
import { parseCityState } from '../../lib/cityState.js';
import { optOutMessageId } from '../../lib/emailMessageId.js';
import { createDraft, approveDraft, listDrafts } from '../messageDrafts.js';
import { pickEmailSenderAccount, sendViaForAccountType } from '../../lib/messageTransport.js';
import { listAccounts } from '../messageAccounts.js';
import { getMessages } from '../messageSync.js';
import { getSettings } from '../settings.js';
import { resolveSubjectId, assertSubjectConsent, withSubjectConsent, dispatchWithSubjectConsent } from './privacySubjects.js';

// ─── Disclosure guardrail (pure) ────────────────────────────────────────────

// The FIXED least-disclosure allowlist — the engine never emits a field outside
// this set to a broker, whatever the broker's form or disclosure_fields asks.
export const DISCLOSURE_ALLOWLIST = Object.freeze([
  'full_name', 'email', 'phone', 'city', 'state', 'dob', 'listing_url',
]);

/**
 * Build the disclosure payload from scan-eligible vault values. Only the fixed
 * allowlist keys are ever populated. Sensitive types can't appear because the
 * vault excludes them from scan-eligibility. `city`/`state` are parsed from the
 * most recent CURRENT address (falls back to any address). Pure.
 * Returns `{ full_name, email, phone, city, state, dob }` (listing_url is
 * per-case, added from the case evidence at send time).
 */
export function buildDisclosurePayload(scanValues = []) {
  return buildDisclosureSelection(scanValues).payload;
}

const hasText = (v) => typeof v?.value === 'string' && v.value.trim();

/**
 * Same payload as buildDisclosurePayload plus `sources`: allowlist field ->
 * id of the vault record the value came from (city/state both name the chosen
 * address record). Draft erasure keys on these ids. Pure.
 */
export function buildDisclosureSelection(scanValues = []) {
  const vectors = buildSearchVectors(scanValues);
  const payload = {};
  if (vectors.names[0]?.full) payload.full_name = vectors.names[0].full;
  if (vectors.emails[0]) payload.email = vectors.emails[0];
  if (vectors.phones[0]) payload.phone = vectors.phones[0];
  // Prefer a current address for city/state; fall back to the first parsed one.
  const loc = vectors.locations.find((l) => l.status === 'current') || vectors.locations[0];
  if (loc?.city) payload.city = loc.city;
  if (loc?.state) payload.state = loc.state;
  // DOB is scan-eligible only if the user opted it in; parse from the raw values.
  const dob = scanValues.find((v) => v.type === 'dob' && typeof v.value === 'string' && v.value.trim());
  if (dob) payload.dob = dob.value.trim();

  // Mirror buildSearchVectors' ordering so each chosen value maps to its record.
  const firstOf = (type) => scanValues.find((v) => v?.type === type && hasText(v));
  const addrs = scanValues.filter((v) => {
    if (v?.type !== 'address' || !hasText(v)) return false;
    const { city, state } = parseCityState(v.value);
    return city || state;
  });
  const addr = addrs.find((v) => (v.status ?? 'current') === 'current') || addrs[0];
  const sources = {};
  const set = (field, rec) => { if (rec?.id) sources[field] = rec.id; };
  if (payload.full_name) set('full_name', firstOf('legal_name'));
  if (payload.email) set('email', firstOf('email'));
  if (payload.phone) set('phone', firstOf('phone'));
  if (payload.dob) set('dob', dob);
  if (payload.city) set('city', addr);
  if (payload.state) set('state', addr);
  return { payload, sources };
}

/**
 * Deduplicated vault record ids behind the disclosed fields. A listing URL was
 * built by an earlier scan, possibly from a different name or address than the
 * current disclosure picks, so it cites the records that scan recorded. Pure.
 */
export function vaultRecordIdsForDisclosure(sources = {}, disclosedFields = [], listingSourceIds = []) {
  const listing = disclosedFields.includes('listing_url') && Array.isArray(listingSourceIds) ? listingSourceIds : [];
  return [...new Set([...disclosedFields.map((f) => sources[f]), ...listing].filter(Boolean))];
}

/**
 * The fields this case may disclose to THIS broker: the fixed allowlist ∩ the
 * broker's declared disclosure_fields ∩ the fields we actually hold a value for.
 * `listing_url` is included only when the case has a captured listing URL. Pure.
 */
export function computeDisclosedFields(broker, payload, { listingUrls = [] } = {}) {
  const declared = Array.isArray(broker?.disclosureFields) ? broker.disclosureFields : [];
  const have = new Set(Object.keys(payload || {}));
  if (listingUrls.length) have.add('listing_url');
  return DISCLOSURE_ALLOWLIST.filter((f) => declared.includes(f) && have.has(f));
}

/** Human-readable one-line-per-field summary of the disclosed identifiers. Pure. */
export function renderDisclosedSummary(disclosedFields, payload, { listingUrls = [] } = {}) {
  const LABELS = {
    full_name: 'Full name', email: 'Email', phone: 'Phone',
    city: 'City', state: 'State', dob: 'Date of birth', listing_url: 'Listing URL',
  };
  // listing_url lines are appended only when the allowlist carries it.
  const urlLines = disclosedFields.includes('listing_url')
    ? listingUrls.map((u) => `- ${LABELS.listing_url}: ${u}`)
    : [];
  return disclosedFields
    .filter((f) => f !== 'listing_url')
    .map((f) => `- ${LABELS[f]}: ${payload[f]}`)
    .concat(urlLines)
    .join('\n');
}

// ─── Lane selection (pure) ──────────────────────────────────────────────────

/**
 * Choose the submission lane for a broker. `email` when the broker declares an
 * email channel and (its method is email OR we prefer the email lane for an
 * anti-bot-walled site with an email fallback). `web_form` when there's an
 * opt-out URL. Otherwise `human` (fax / phone / mail / gov-ID → digest). Pure.
 */
export function chooseLane(broker) {
  const optout = broker?.optout || {};
  const hasEmail = typeof optout.email === 'string' && optout.email.includes('@');
  const hasUrl = typeof optout.url === 'string' && /^https?:\/\//i.test(optout.url);
  if (optout.method === 'email') return hasEmail ? 'email' : 'human';
  // An anti-bot-walled form with an email fallback goes the email route (a web
  // submission would just hit the wall → blocked).
  if (broker?.antibot && hasEmail) return 'email';
  if (hasUrl) return 'web_form';
  if (hasEmail) return 'email';
  return 'human';
}

/**
 * Which template a broker's email lane uses. CCPA/CPRA for a CA-registry or
 * CCPA-noted broker, GDPR when the notes mention it, else generic. Pure — the
 * caller passes the disclosure payload so a CA-address subject prefers CCPA.
 */
export function chooseEmailTemplate(broker, payload = {}) {
  const notes = `${broker?.optout?.notes || ''}`.toLowerCase();
  if (notes.includes('gdpr')) return 'gdpr';
  if (notes.includes('cpra')) return 'cpra';
  if (notes.includes('ccpa') || broker?.source === 'ca_registry' || payload.state === 'CA') return 'ccpa';
  return 'generic';
}

// ─── Email template rendering ───────────────────────────────────────────────

const TEMPLATE_NAMES = Object.freeze(['ccpa', 'cpra', 'gdpr', 'generic']);
const templateCache = new Map();

async function loadTemplate(name) {
  const key = TEMPLATE_NAMES.includes(name) ? name : 'generic';
  if (templateCache.has(key)) return templateCache.get(key);
  const path = join(PATHS.root, 'data.reference', 'privacy', 'email-templates', `${key}.txt`);
  const raw = await readFile(path, 'utf8');
  templateCache.set(key, raw);
  return raw;
}

/** Fill `{{token}}` placeholders. Pure. Unknown tokens collapse to ''. */
export function fillTemplate(raw, tokens) {
  return String(raw).replace(/\{\{(\w+)\}\}/g, (_, k) => (tokens[k] ?? ''));
}

/**
 * Render an opt-out email into `{ subject, body }`. The first "Subject:" line of
 * the template becomes the subject; the remainder is the body. Recipient is NOT
 * decided here — the caller locks it to the broker's declared address.
 */
export async function renderOptOutEmail({ broker, payload, disclosedFields, listingUrls = [], now = new Date(), templateLoader = loadTemplate }) {
  const templateName = chooseEmailTemplate(broker, payload);
  const raw = await templateLoader(templateName);
  // Least-disclosure: listing URLs render only in the dedicated listingSection
  // (not duplicated in the summary), and only when allowlisted; likewise the name.
  const allowListingUrls = disclosedFields.includes('listing_url');
  const allowFullName = disclosedFields.includes('full_name');
  const disclosedSummary = renderDisclosedSummary(disclosedFields, payload, { listingUrls: [] });
  const listingSection = allowListingUrls && listingUrls.length
    ? `The specific listing(s) to remove:\n${listingUrls.map((u) => `  ${u}`).join('\n')}\n`
    : '';
  const filled = fillTemplate(raw, {
    fullName: allowFullName && payload.full_name ? payload.full_name : 'the requesting individual',
    brokerName: broker?.name || broker?.id || 'the data broker',
    disclosedSummary,
    listingSection,
    requestDate: now.toISOString().slice(0, 10),
  });
  const lines = filled.split('\n');
  const subjectLine = lines.find((l) => l.toLowerCase().startsWith('subject:'));
  const subject = subjectLine ? subjectLine.replace(/^subject:\s*/i, '').trim() : `Opt-out request — ${broker?.name || broker?.id}`;
  const body = lines.filter((l) => l !== subjectLine).join('\n').trim();
  return { subject, body, templateName };
}

// ─── Verification anti-phishing scoring (pure) ──────────────────────────────

function parseHttpHost(raw) {
  if (typeof raw !== 'string') return null;
  let url;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.username || url.password) return null;
  return url.hostname.toLowerCase().replace(/\.$/, '').replace(/^www\./, '');
}

// The broker's own domains, from its urls.* + optout.url + optout.email.
export function brokerDomains(broker) {
  const domains = new Set();
  const addUrl = (u) => {
    const host = parseHttpHost(u);
    if (host) domains.add(host);
  };
  for (const u of Object.values(broker?.urls || {})) addUrl(u);
  addUrl(broker?.optout?.url);
  const email = broker?.optout?.email;
  if (typeof email === 'string' && email.includes('@')) {
    domains.add(email.split('@')[1].toLowerCase().replace(/^www\./, ''));
  }
  return [...domains];
}

// Registrable-ish suffix match: the link host equals a broker domain or is a
// subdomain of it (foo.spokeo.com matches spokeo.com).
function hostMatchesDomain(host, domain) {
  return host === domain || host.endsWith(`.${domain}`);
}

/**
 * Score a candidate inbox message as a genuine broker confirmation. A message
 * is trusted ONLY when it carries a link whose host matches one of the broker's
 * declared domains (anti-phishing) AND its text reads like a confirmation.
 * Returns `{ isConfirmation, hasVerificationLink, verificationUrl, score, reason }`.
 * Pure.
 */
export function scoreVerificationEmail(message, broker) {
  const domains = brokerDomains(broker);
  const subject = String(message?.subject || '');
  const body = String(message?.bodyText || message?.body || message?.snippet || '');
  const lower = `${subject}\n${body}`.toLowerCase();
  const matchesBroker = (raw) => {
    const host = parseHttpHost(raw);
    return host && domains.some((d) => hostMatchesDomain(host, d));
  };
  const linkPattern = /https?:\/\/[^\s"'<>)]+/gi;
  const matchingUrl = body.match(linkPattern)?.find(matchesBroker) || null;
  const domainMatch = Boolean(matchingUrl) || Boolean(subject.match(linkPattern)?.some(matchesBroker));

  const confirmWords = ['confirm', 'verify', 'verification', 'opt-out', 'opt out', 'removal', 'suppress', 'unsubscribe', 'request received'];
  const looksLikeConfirmation = confirmWords.some((w) => lower.includes(w));
  const verificationWords = ['click', 'confirm your', 'verify your', 'to complete', 'confirmation link'];
  const hasVerificationLink = Boolean(matchingUrl) && verificationWords.some((w) => lower.includes(w));

  let score = 0;
  if (domainMatch) score += 0.6;
  if (looksLikeConfirmation) score += 0.3;
  if (hasVerificationLink) score += 0.1;

  return {
    isConfirmation: domainMatch && looksLikeConfirmation,
    hasVerificationLink,
    verificationUrl: hasVerificationLink ? matchingUrl : null,
    score: Math.round(score * 100) / 100,
    reason: !domainMatch ? 'no_domain_match' : (!looksLikeConfirmation ? 'not_confirmation_text' : 'ok'),
  };
}

// ─── Lane executors (side-effecting; injectable) ────────────────────────────

/**
 * WEB-FORM lane. PortOS never submits a broker web form on the operator's
 * behalf (that is external publication, a human step): the case is queued as a
 * `human_task_queued` digest item carrying the playbook and the prepared
 * disclosure, and the user runs the form themselves. Never touches a CAPTCHA.
 */
export async function webFormLane(broker, kase, { disclosedFields, now = new Date() }) {
  const optoutUrl = broker?.optout?.url;
  await transitionCase(kase.id, 'human_task_queued', {
    channel: 'web_form', disclosedFields,
    evidence: {
      lane: 'web_form', optout_url: optoutUrl || null,
      playbook: broker?.optout?.playbook || [], disclosed: disclosedFields,
      requires: 'manual_submit',
    },
    reason: optoutUrl ? 'manual_submit_required' : 'no_optout_url', now,
  });
  return { caseId: kase.id, lane: 'web_form', outcome: 'human_task_queued' };
}

/**
 * EMAIL lane. Renders the rights-request template, LOCKS the recipient to the
 * broker's declared address, and creates a `draft` in the messages queue.
 * `autoApprove` (settings toggle) only marks the draft approved; it is NEVER
 * sent from here: the user sends it from Comms. The case stays in progress
 * until the verification pass sees a successful send.
 * Deps injectable.
 */
export async function emailLane(broker, kase, {
  disclosedFields, payload, vaultRecordIds = [], listingUrls = [], autoApprove = false, now = new Date(),
  accountsProvider = listAccounts, draftCreator = createDraft, draftApprover = approveDraft,
}) {
  const to = broker?.optout?.email;
  if (typeof to !== 'string' || !to.includes('@')) {
    await transitionCase(kase.id, 'human_task_queued', { channel: 'email', reason: 'no_broker_email', now });
    return { caseId: kase.id, lane: 'email', outcome: 'human_task_queued' };
  }
  const accounts = await accountsProvider();
  const account = pickEmailSenderAccount(accounts);
  if (!account) {
    return { caseId: kase.id, lane: 'email', outcome: 'account_required',
      nextAction: 'Connect a Gmail or Outlook account to send opt-out emails' };
  }
  const { subject, body, templateName } = await renderOptOutEmail({ broker, payload, disclosedFields, listingUrls, now });
  return withSubjectConsent(kase.subjectId, { scope: 'broker_optout', action: 'prepare opt-out email' }, async (owner) => {
    const draft = await draftCreator({
      accountId: account.id,
      to: [to], // recipient LOCKED to the broker's declared address
      subject,
      body,
      generatedBy: 'privacy-optout',
      privacyMeta: { subjectId: owner.id, vaultRecordIds, caseId: kase.id },
      sendVia: sendViaForAccountType(account.type), // the account's real transport, not an assumed Gmail API
    });

    if (autoApprove) await draftApprover(draft.id);
    const prepared = await transitionCase(kase.id, 'optout_in_progress', {
      channel: 'email', disclosedFields, reason: null,
      evidence: { lane: 'email', to, template: templateName, draftId: draft.id, autoApproved: autoApprove, disclosed: disclosedFields },
      now,
    });
    return { caseId: kase.id, lane: 'email', outcome: 'optout_in_progress', draftId: draft.id, autoApproved: autoApprove, case: prepared };
  });
}

// ─── Planner (pure) ─────────────────────────────────────────────────────────

// States the opt-out pass acts on for a NEW submission. `found`/`indirect_exposure`
// are the actionable exposures; a `reappeared` case (re-listed after removal) is
// re-worked too.
const SUBMITTABLE = new Set(['found', 'indirect_exposure', 'reappeared']);
// States whose verification the pass polls forward.
const VERIFY_POLL = new Set(['optout_in_progress', 'submitted', 'verification_pending', 'awaiting_processing']);

/**
 * Order the actionable cases: cluster PARENTS first (one suppression covers the
 * children), then `found` before `indirect_exposure`, then by broker name. Pure.
 * `casesWithBroker` is `[{ case, broker }]`.
 */
export function planOptOutActions(casesWithBroker = []) {
  const submit = casesWithBroker.filter(({ case: c }) => SUBMITTABLE.has(c.state));
  const verify = casesWithBroker.filter(({ case: c }) => VERIFY_POLL.has(c.state));
  const stateRank = { found: 0, reappeared: 0, indirect_exposure: 1 };
  submit.sort((a, b) => {
    const pa = a.broker?.clusterParent ? 1 : 0;
    const pb = b.broker?.clusterParent ? 1 : 0;
    if (pa !== pb) return pa - pb; // parents (no clusterParent) first
    const ra = stateRank[a.case.state] ?? 2;
    const rb = stateRank[b.case.state] ?? 2;
    if (ra !== rb) return ra - rb;
    return String(a.broker?.name || '').localeCompare(String(b.broker?.name || ''));
  });
  return { submit, verify };
}

// ─── Verification pass ──────────────────────────────────────────────────────

export const DEFAULT_MAX_VERIFICATION_RECHECKS = 3;

function deliveredOptOutAttempt(kase, draft) {
  if (draft?.status !== 'sent' || draft.generatedBy !== 'privacy-optout' || !draft.accountId
    || draft.privacyMeta?.caseId !== kase.id || draft.privacyMeta?.subjectId !== kase.subjectId) return null;
  // Recipients remain editable in Comms. A reply to a redirected draft is not broker evidence.
  if (!kase.evidence.to || draft.to?.length !== 1 || draft.to[0] !== kase.evidence.to || draft.cc?.length) return null;
  const attempt = draft.sendAttempts?.find(a => a.id === draft.sendAttemptId && a.outcome === 'sent');
  return attempt?.id && Number.isFinite(Date.parse(attempt.finishedAt)) ? attempt : null;
}

// A delivered browser draft can be marked submitted. Only the Gmail API transport
// writes the per-attempt Message-ID that lets a direct reply identify its request.
async function advanceEmailCases(cases, { draftsProvider, messagesProvider, now }) {
  const candidates = cases.filter(c => ['optout_in_progress', 'submitted'].includes(c.state)
    && c.channel === 'email' && c.evidence?.draftId);
  const advanced = [];
  if (!candidates.length) return advanced;
  const drafts = new Map((await draftsProvider({ status: 'sent' })).map(d => [d.id, d]));
  const mailboxes = new Map();
  for (const c of candidates) {
    const draft = drafts.get(c.evidence.draftId);
    const attempt = deliveredOptOutAttempt(c, draft);
    if (!attempt) continue;
    if (c.state === 'optout_in_progress') {
      const result = await transitionCase(c.id, 'submitted', { expectedDraftId: draft.id, expectedState: c.state, now });
      if (result.skipped) continue;
    }
    if (draft.sendVia !== 'api') continue;
    const broker = await getBroker(c.brokerId);
    if (!broker) continue;
    if (!mailboxes.has(draft.accountId)) {
      const inbox = await messagesProvider({ accountId: draft.accountId, limit: 200 });
      mailboxes.set(draft.accountId, inbox.messages);
    }
    const requestId = optOutMessageId(attempt.id);
    const sentAt = Date.parse(attempt.finishedAt);
    for (const m of mailboxes.get(draft.accountId)) {
      if (m.accountId !== draft.accountId || m.inReplyTo !== requestId || !(Date.parse(m.date) >= sentAt)
        || !Array.isArray(m.labels) || !m.labels.includes('INBOX') || m.labels.includes('SENT') || m.labels.includes('DRAFT')) continue;
      const score = scoreVerificationEmail(m, broker);
      if (!score.isConfirmation) continue;
      const result = await transitionCase(c.id, 'verification_pending', {
        expectedDraftId: draft.id, expectedState: 'submitted', now,
        evidence: { ...c.evidence, verification: { messageId: m.id, score: score.score },
          ...(score.verificationUrl ? { verification_url: score.verificationUrl } : {}) },
      });
      if (!result.skipped) advanced.push({ caseId: c.id, brokerId: c.brokerId });
      break;
    }
  }
  return advanced;
}

/**
 * Poll the synced inbox for a broker confirmation for each `submitted` case and
 * advance it to `verification_pending` (anti-phishing gated). Then a verifying
 * re-scan of `verification_pending`, `awaiting_processing`, and due `submitted`
 * cases decides `confirmed_removed` (not_found) — the ONLY path to that state.
 * Still-listed cases go to `awaiting_processing` or, at the recheck limit,
 * `human_task_queued` (optout_unfulfilled).
 * Due confirmed_removed cases are also re-probed: a hit reopens removal work,
 * absence renews the 30-day check, and inconclusive probes preserve the case.
 * Deps injectable (no network in tests).
 */
export async function runVerificationPass({
  now = new Date(), messagesProvider = getMessages, draftsProvider = listDrafts, removalProbe = probeBroker, probeDeps = {},
  subjectId, maxVerificationRechecks = DEFAULT_MAX_VERIFICATION_RECHECKS,
} = {}) {
  // CONSENT GATE — the verification pass re-probes brokers for the subject as
  // part of the removal workflow, so it is gated on `broker_optout` exactly
  // like the submission pass.
  const resolvedSubjectId = resolveSubjectId(subjectId);
  const purpose = { scope: 'broker_optout', action: 'opt-out verification pass' };
  await assertSubjectConsent(resolvedSubjectId, purpose);
  const cases = await listBrokerCases({ subjectId: resolvedSubjectId });
  const advanced = await advanceEmailCases(cases, { draftsProvider, messagesProvider, now });
  const confirmed = [];
  const unfulfilled = [];
  const reappeared = [];
  // Give submissions time to be processed and recheck settled removals periodically.
  const toVerify = (await listBrokerCases({ subjectId: resolvedSubjectId })).filter((c) =>
    c.state === 'verification_pending' || c.state === 'awaiting_processing' ||
    ((c.state === 'submitted' || c.state === 'confirmed_removed') &&
      (!c.nextRecheckAt || new Date(c.nextRecheckAt).getTime() <= now.getTime())));
  if (toVerify.length) {
    const scanValues = await listScanEligibleValues({ subjectId: resolvedSubjectId });
    const vectors = buildSearchVectors(scanValues);
    for (const c of toVerify) {
      const broker = await getBroker(c.brokerId);
      if (!broker) continue;
      // READ-ONLY probe (no ledger write) — a raw scan verdict is gated out of
      // opt-out-owned states, so probeBroker classifies the CURRENT listing
      // without touching the case. `not_found` is the ONLY path to confirmed.
      const probed = await dispatchWithSubjectConsent(resolvedSubjectId, purpose, () =>
        removalProbe(broker, vectors, { ...probeDeps, subjectId: resolvedSubjectId, verifyingRemoval: true }).catch(onBrokerFetchFailure));
      if (!probed || probed.skipped) continue;
      if (probed.verdict === 'not_found') {
        await transitionCase(c.id, 'confirmed_removed', { viaRescan: true, evidence: { ...(c.evidence || {}), verifiedRemovedAt: now.toISOString() }, now });
        confirmed.push({ caseId: c.id, brokerId: c.brokerId });
        continue;
      }
      // The recheck limit counts observed exposure. Blocked or unknown probes
      // preserve the entire case, including its evidence and next recheck date.
      if (probed.verdict !== 'found' && probed.verdict !== 'indirect_exposure') continue;
      if (c.state === 'confirmed_removed') {
        const result = await transitionCase(c.id, 'reappeared', {
          subjectId: resolvedSubjectId, scanSources: vectors.sources,
          viaRescan: true, found: probed.found, reason: null,
          evidence: { ...(c.evidence || {}), ...(probed.evidence || {}), verificationRechecks: 0 },
          now,
        });
        if (!result.skipped) reappeared.push({ caseId: c.id, brokerId: c.brokerId });
        continue;
      }
      const currentRechecks = c.evidence?.verificationRechecks ?? c.evidence?.recheckCount ?? 0;
      const rechecks = currentRechecks + 1;
      if (rechecks >= maxVerificationRechecks) {
        await transitionCase(c.id, 'human_task_queued', {
          reason: 'optout_unfulfilled',
          evidence: { ...(c.evidence || {}), verificationRechecks: rechecks, unfulfilledAt: now.toISOString() },
          now,
        });
        unfulfilled.push({ caseId: c.id, brokerId: c.brokerId });
      } else {
        await transitionCase(c.id, 'awaiting_processing', {
          evidence: { ...(c.evidence || {}), verificationRechecks: rechecks },
          now,
        });
      }
    }
  }
  console.log(`✅ Verification pass: ${advanced.length} advanced, ${confirmed.length} confirmed removed, ${reappeared.length} reappeared, ${unfulfilled.length} unfulfilled → human task`);
  return { advanced, confirmed, unfulfilled, reappeared };
}

// ─── Main run loop ──────────────────────────────────────────────────────────

/**
 * Run one opt-out pass. USER-TRIGGERED (route) or USER-SCHEDULED (cron) ONLY.
 * Order (per design): refresh already handled by scan; here we (1) submit
 * `found` cluster-parents-first via the chosen lane, (2) email `indirect_exposure`,
 * (3) poll verifications, (4) leave `blocked`/`human_task_queued` for the digest.
 *
 * Reads `privacy.recheck.autoApproveOptOutEmails` (default OFF) from settings; it
 * pre-approves drafts for the human to send. Nothing is sent or submitted here.
 */
export async function runOptOutPass({
  now = new Date(), settingsProvider = getSettings, runVerification = true, subjectId,
} = {}) {
  // CONSENT GATE — BEFORE any vault read, broker fetch, or draft creation. NO
  // CONSENT, NO ACTION: a subject without an active `broker_optout` grant is
  // refused (403) here in the service, not merely in the UI.
  const resolvedSubjectId = resolveSubjectId(subjectId);
  await assertSubjectConsent(resolvedSubjectId, { scope: 'broker_optout', action: 'broker opt-out pass' });
  const cases = await recoverMissingOptOutDrafts(
    await listBrokerCases({ subjectId: resolvedSubjectId, includeIdentity: true }), now,
  );
  const settings = await settingsProvider();
  const recheck = settings?.privacy?.recheck || {};
  const autoApprove = recheck.autoApproveOptOutEmails === true;

  const scanValues = await listScanEligibleValues({ subjectId: resolvedSubjectId });
  const { payload, sources } = buildDisclosureSelection(scanValues);
  if (!payload.full_name) {
    console.log('📋 Opt-out pass aborted: no scan-eligible name in the vault');
    return { submitted: [], skipped: 0, verification: null, subjectId: resolvedSubjectId, reason: 'no_disclosure_identity' };
  }

  const brokers = await listBrokers({ enabled: true });
  const brokerById = new Map(brokers.map((b) => [b.id, b]));
  const casesWithBroker = cases
    .map((c) => ({ case: c, broker: brokerById.get(c.brokerId) }))
    .filter((x) => x.broker);
  const { submit } = planOptOutActions(casesWithBroker);

  const submitted = [];
  const nextActions = new Set();
  let skipped = 0;
  for (const { case: kase, broker } of submit) {
    // Listing URLs live in the case's sealed identity evidence (#8333).
    const listingUrls = Array.isArray(kase.identity?.listing_urls) ? kase.identity.listing_urls : [];
    const disclosedFields = computeDisclosedFields(broker, payload, { listingUrls });
    const lane = chooseLane(broker);
    if (lane === 'human') {
      await transitionCase(kase.id, 'human_task_queued', { reason: 'human_only_channel', channel: broker.optout?.method || 'unknown', now });
      submitted.push({ caseId: kase.id, brokerId: broker.id, lane: 'human', outcome: 'human_task_queued' });
      continue;
    }
    if (disclosedFields.filter((f) => f !== 'listing_url').length === 0) {
      // Nothing safe to disclose — don't submit an empty request.
      skipped += 1;
      continue;
    }
    const result = lane === 'email'
      ? await emailLane(broker, kase, { disclosedFields, payload, vaultRecordIds: vaultRecordIdsForDisclosure(sources, disclosedFields, kase.identity?.source_record_ids), listingUrls, autoApprove, now })
      : await webFormLane(broker, kase, { disclosedFields, now });
    if (result.outcome === 'account_required') {
      skipped += 1;
      nextActions.add(result.nextAction);
    } else {
      submitted.push({ brokerId: broker.id, ...result });
    }
  }

  const verification = runVerification
    ? await runVerificationPass({ now, subjectId: resolvedSubjectId })
    : null;

  console.log(`📋 Opt-out pass: ${submitted.length} actioned, ${skipped} skipped (autoApprove=${autoApprove})`);
  return { submitted, skipped, nextActions: [...nextActions], verification, subjectId: resolvedSubjectId, autonomy: { autoApprove } };
}

// ─── Human-task digest ──────────────────────────────────────────────────────

/**
 * Aggregate the cases that need a human: `human_task_queued` (auto-submit off,
 * fax/phone/gov-ID channels, mid-flow surprises), `blocked` (anti-bot walls) and
 * `verification_pending` (the broker's confirmation link awaits a click).
 * Each item carries the broker, the reason, the prepared disclosure, and the
 * playbook so the UI digest is an actionable checklist. Read-only.
 */
export async function getOptOutDigest({ subjectId } = {}) {
  const resolvedSubjectId = resolveSubjectId(subjectId);
  const [human, blocked, verifying] = await Promise.all([
    listBrokerCases({ state: 'human_task_queued', subjectId: resolvedSubjectId, includeIdentity: true }),
    listBrokerCases({ state: 'blocked', subjectId: resolvedSubjectId, includeIdentity: true }),
    listBrokerCases({ state: 'verification_pending', subjectId: resolvedSubjectId, includeIdentity: true }),
  ]);
  const toItem = (c) => ({
    caseId: c.id,
    brokerId: c.brokerId,
    brokerName: c.brokerName,
    state: c.state,
    // Passed through from listBrokerCases' rowToCase (server-derived legal
    // manual moves) so the digest action strip filters the same as the drawer.
    allowedTransitions: c.allowedTransitions,
    reason: c.reason || null,
    channel: c.channel || null,
    disclosedFields: c.disclosedFields || [],
    optoutUrl: c.evidence?.optout_url || null,
    // Filled broker-search URL for blocked cases — lets the digest offer
    // "check manually in your browser" (the sanctioned path past a bot wall).
    // Decrypted from the sealed identity evidence (#8333); null once erased.
    searchUrl: c.identity?.search_url || null,
    // The broker's confirmation link, sealed like searchUrl; null once erased.
    verificationUrl: c.identity?.verification_url || null,
    playbook: c.evidence?.playbook || [],
    nextRecheckAt: c.nextRecheckAt,
  });
  const items = [...human.map(toItem), ...blocked.map(toItem), ...verifying.map(toItem)];
  return {
    total: items.length,
    subjectId: resolvedSubjectId,
    humanTasks: human.length,
    blocked: blocked.length,
    verifying: verifying.length,
    items,
  };
}
