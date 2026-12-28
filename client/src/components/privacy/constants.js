// Privacy Center shared enums + display labels (issue #2142). Kept in sync with
// the server Zod schemas in server/lib/privacyValidation.js — a mismatch would
// let the UI offer a value the API rejects.

// ── Household subjects (#3658) ──────────────────────────────────────────────
// Mirrors PRIVACY_SELF_SUBJECT_ID — the seeded subject every pre-#3658 record
// backfilled to. The UI treats it as undeletable and as the default scope.
export const SELF_SUBJECT_ID = '00000000-0000-4000-8000-000000000001';

// Mirrors PRIVACY_SUBJECT_RELATIONSHIPS.
export const SUBJECT_RELATIONSHIPS = [
  { id: 'self', label: 'Self' },
  { id: 'partner', label: 'Partner' },
  { id: 'child', label: 'Child' },
  { id: 'parent', label: 'Parent' },
  { id: 'dependent', label: 'Dependent' },
  { id: 'other', label: 'Other' },
];

// Mirrors PRIVACY_CONSENT_METHODS — how this person's consent was captured.
// The engine refuses to scan or submit opt-outs for a subject with no consent
// row, so this is a required field when adding a household member.
export const CONSENT_METHODS = [
  { id: 'self', label: 'Self (my own data)' },
  { id: 'verbal', label: 'Verbal' },
  { id: 'written', label: 'Written' },
  { id: 'signed_form', label: 'Signed form' },
  { id: 'guardian', label: 'Guardian' },
  { id: 'power_of_attorney', label: 'Power of attorney' },
  { id: 'other', label: 'Other' },
];

// Mirrors PRIVACY_CONSENT_SCOPES — each purpose is granted separately (#8332).
export const CONSENT_SCOPES = [
  { id: 'pii_vault', label: 'PII vault (local only)' },
  { id: 'broker_scan', label: 'Broker exposure scan' },
  { id: 'broker_optout', label: 'Broker opt-out requests' },
];

// The revocable external-disclosure purposes (mirrors
// PRIVACY_BROKER_CONSENT_SCOPES), with the disclosure each one makes — the
// Household drawer states it next to the grant control so the person granting
// knows exactly what leaves this machine and to whom.
export const BROKER_CONSENT_PURPOSES = [
  {
    id: 'broker_scan',
    label: 'Broker exposure scan',
    disclosure: 'Searches each enabled data broker’s site using this person’s scan-eligible name and city/state, so those values are sent to the broker in its search URL. Read-only — nothing is submitted.',
  },
  {
    id: 'broker_optout',
    label: 'Broker opt-out requests',
    disclosure: 'Sends removal requests (email or web form) to data brokers that list this person, disclosing their full name, email, phone, and city/state — plus date of birth when a broker requires it — and re-checks those brokers to verify removal.',
  },
];

export const VAULT_TYPES = [
  { id: 'legal_name', label: 'Legal name' },
  { id: 'address', label: 'Address' },
  { id: 'phone', label: 'Phone' },
  { id: 'email', label: 'Email' },
  { id: 'dob', label: 'Date of birth' },
  { id: 'ssn', label: 'SSN' },
  { id: 'passport', label: 'Passport' },
  { id: 'drivers_license', label: "Driver's license" },
  { id: 'financial_account', label: 'Financial account' },
  { id: 'custom', label: 'Custom' },
];

// Mirrors PRIVACY_SENSITIVE_TYPES — these can never be used for broker scans.
// `website_login` is managed by the Website Logins section, not VAULT_TYPES.
export const WEBSITE_LOGIN_TYPE = 'website_login';
export const SENSITIVE_TYPES = ['ssn', 'passport', 'drivers_license', 'financial_account', WEBSITE_LOGIN_TYPE];

export const VAULT_STATUSES = [
  { id: 'current', label: 'Current' },
  { id: 'previous', label: 'Previous' },
];

export const ORG_CATEGORIES = [
  { id: 'bank', label: 'Bank' },
  { id: 'utility', label: 'Utility' },
  { id: 'government', label: 'Government' },
  { id: 'employer', label: 'Employer' },
  { id: 'subscription', label: 'Subscription' },
  { id: 'medical', label: 'Medical' },
  { id: 'insurance', label: 'Insurance' },
  { id: 'platform', label: 'Platform' },
  { id: 'broker', label: 'Data broker' },
  { id: 'other', label: 'Other' },
];

export const ORG_TRUST_LEVELS = [
  { id: 'trusted', label: 'Trusted' },
  { id: 'tolerated', label: 'Tolerated' },
  { id: 'unwanted', label: 'Unwanted' },
];

export const ORG_STATUSES = [
  { id: 'active', label: 'Active' },
  { id: 'closed', label: 'Closed' },
  { id: 'opted_out', label: 'Opted out' },
];

export const ORG_HOLDING_STATUSES = [
  { id: 'current', label: 'Current' },
  { id: 'update_pending', label: 'Update pending' },
  { id: 'updated', label: 'Updated' },
  { id: 'removed', label: 'Removed' },
  { id: 'unknown', label: 'Unknown' },
];

// Change-of-address event kinds (issue #2143) — mirrors PRIVACY_CHANGE_KINDS.
export const CHANGE_KINDS = [
  { id: 'address_change', label: 'Address change' },
  { id: 'phone_change', label: 'Phone change' },
  { id: 'email_change', label: 'Email change' },
  { id: 'name_change', label: 'Name change' },
  { id: 'other', label: 'Other' },
];

// Which vault type each change kind operates on — drives the Declare drawer's
// record picker and the derived default kind.
export const KIND_FOR_TYPE = {
  address: 'address_change',
  phone: 'phone_change',
  email: 'email_change',
  legal_name: 'name_change',
};

// Tailwind tone classes per trust level (pre-composed — the JIT needs whole tokens).
export const TRUST_TONE = {
  trusted: 'bg-port-success/15 text-port-success border-port-success/30',
  tolerated: 'bg-port-warning/15 text-port-warning border-port-warning/30',
  unwanted: 'bg-port-error/15 text-port-error border-port-error/30',
};

export const HOLDING_TONE = {
  current: 'bg-gray-700/40 text-gray-300 border-gray-600/40',
  update_pending: 'bg-port-warning/15 text-port-warning border-port-warning/30',
  updated: 'bg-port-success/15 text-port-success border-port-success/30',
  removed: 'bg-gray-700/40 text-gray-400 border-gray-600/40',
  unknown: 'bg-gray-700/40 text-gray-400 border-gray-600/40',
};

// ── Data-broker opt-out (issue #2146) ───────────────────────────────────────
// Case states — mirrors CASE_STATES / PRIVACY_BROKER_CASE_STATES on the server.
export const CASE_STATES = [
  { id: 'unscanned', label: 'Unscanned' },
  { id: 'found', label: 'Found' },
  { id: 'not_found', label: 'Not found' },
  { id: 'indirect_exposure', label: 'Indirect exposure' },
  { id: 'blocked', label: 'Blocked' },
  { id: 'optout_in_progress', label: 'In progress' },
  { id: 'submitted', label: 'Submitted' },
  { id: 'verification_pending', label: 'Verifying' },
  { id: 'awaiting_processing', label: 'Awaiting' },
  { id: 'confirmed_removed', label: 'Removed' },
  { id: 'human_task_queued', label: 'Human task' },
  { id: 'reappeared', label: 'Reappeared' },
];

// Pre-composed Tailwind tone tokens per case state (JIT needs whole class names).
export const CASE_STATE_TONE = {
  unscanned: 'bg-gray-700/40 text-gray-400 border-gray-600/40',
  found: 'bg-port-error/15 text-port-error border-port-error/30',
  not_found: 'bg-gray-700/40 text-gray-400 border-gray-600/40',
  indirect_exposure: 'bg-port-warning/15 text-port-warning border-port-warning/30',
  // Warning (not error) tone: blocked means "unknown — needs a manual check,"
  // not "exposure confirmed."
  blocked: 'bg-port-warning/15 text-port-warning border-port-warning/30',
  optout_in_progress: 'bg-port-accent/15 text-port-accent border-port-accent/30',
  submitted: 'bg-port-accent/15 text-port-accent border-port-accent/30',
  verification_pending: 'bg-port-accent/15 text-port-accent border-port-accent/30',
  awaiting_processing: 'bg-port-warning/15 text-port-warning border-port-warning/30',
  confirmed_removed: 'bg-port-success/15 text-port-success border-port-success/30',
  human_task_queued: 'bg-port-warning/15 text-port-warning border-port-warning/30',
  reappeared: 'bg-port-error/15 text-port-error border-port-error/30',
};

// The exposure-map header chips, in display order (a curated subset + grouping).
export const EXPOSURE_MAP_STATES = [
  'found', 'indirect_exposure', 'optout_in_progress', 'submitted',
  'verification_pending', 'awaiting_processing', 'confirmed_removed',
  'blocked', 'human_task_queued', 'not_found',
];

// Manual case actions a human can take per state, as a PRESENTATION table
// (labels/tones/icons are UI concerns). The drawer + digest action strips both
// render from this table, so the rule lives in ONE place. Legality is NOT
// hardcoded here: `manualCaseActions()` filters each entry against the case's
// server-supplied `allowedTransitions` (derived from STATE_TRANSITIONS in
// server/services/privacy/privacyBrokers.js), so the UI structurally cannot offer an
// illegal transition or drift from the server. e.g. a blocked case's positive
// outcome is "I'm listed" (→ found); blocked → submitted is not legal and the
// server list simply never contains `submitted`, so it can never render.
export const CASE_ACTIONS = {
  blocked: [
    { target: 'found', label: "I'm listed", tone: 'error', icon: 'check' },
    { target: 'not_found', label: 'Dismiss (not found)', tone: 'muted', icon: 'x' },
  ],
  found: [
    { target: 'not_found', label: 'Dismiss (not found)', tone: 'muted', icon: 'x' },
  ],
  indirect_exposure: [
    { target: 'not_found', label: 'Dismiss (not found)', tone: 'muted', icon: 'x' },
  ],
  human_task_queued: [
    { target: 'submitted', label: 'Mark done', tone: 'success', icon: 'check' },
    { target: 'not_found', label: 'Dismiss (not found)', tone: 'muted', icon: 'x' },
  ],
};

// Pre-composed Tailwind tone tokens per action tone (JIT needs whole classes).
// `chip` = digest icon button, `button` = drawer labeled button.
export const ACTION_TONES = {
  error: {
    chip: 'text-port-error hover:bg-port-error/10',
    button: 'border-port-error/40 text-port-error hover:bg-port-error/10',
  },
  success: {
    chip: 'text-port-success hover:bg-port-success/10',
    button: 'border-port-success/40 text-port-success hover:bg-port-success/10',
  },
  muted: {
    chip: 'text-gray-400 hover:text-white hover:bg-port-border/50',
    button: 'border-port-border text-gray-400 hover:text-white hover:bg-port-card',
  },
};

// The manual action descriptors the UI may render for a case, gated by the
// server-supplied `allowedTransitions` so an illegal/absent transition is never
// offered. If `allowedTransitions` is absent (older payload / stale cached
// client), fall back to the curated table as-is — every curated entry is legal
// by construction, so this is a safe best-effort, not a legality bypass.
export function manualCaseActions(state, allowedTransitions) {
  const actions = CASE_ACTIONS[state] || [];
  if (!Array.isArray(allowedTransitions)) return actions;
  return actions.filter((a) => allowedTransitions.includes(a.target));
}

// Plain-language labels for the engine's reason and channel codes, so no raw
// code reaches the screen. One table serves the digest and the case drawer;
// `caseCodeLabel` gives unknown codes a readable fallback.
export const CASE_REASONS = {
  manual_submit_required: 'Submit the broker’s opt-out form yourself',
  no_optout_url: 'No opt-out page on file, so check the broker’s site',
  human_only_channel: 'This broker only accepts phone, fax or ID-based requests',
  auto_submit_disabled: 'Automatic submission is off',
  no_broker_email: 'No opt-out email address on file',
  antibot_wall: 'The broker blocks automated checks',
  optout_unfulfilled: 'Still listed after repeated re-checks',
  web_form: 'Web form',
  email: 'Email',
  phone: 'Phone',
  fax: 'Fax',
  mail: 'Postal mail',
  unknown: 'Unknown channel',
};

export const caseCodeLabel = (code) => {
  if (!code) return '';
  if (CASE_REASONS[code]) return CASE_REASONS[code];
  const words = String(code).replace(/[_-]+/g, ' ').trim().toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
};

export const BROKER_SOURCES = [
  { id: 'curated', label: 'Curated' },
  { id: 'badbool', label: 'BADBOOL' },
  { id: 'ca_registry', label: 'CA registry' },
];

export const BROKER_CONFIDENCE = [
  { id: 'field_verified', label: 'Field-verified' },
  { id: 'documented', label: 'Documented' },
  { id: 'auto', label: 'Auto' },
];

export const labelFor = (list, id) => list.find((x) => x.id === id)?.label ?? id;

// Shared form-input styling for the Privacy drawers (was copy-pasted verbatim
// in each of them).
export const INPUT_CLS = 'w-full bg-port-bg border border-port-border rounded px-3 py-2 text-white text-sm focus:outline-hidden focus:border-port-accent';

// Path to a Privacy tab under the active household subject (#3658). `self` is
// the server's default scope, so it is elided from the URL. Deliberately drops
// any other search param (e.g. the brokers tab's `?case=`) — a cross-tab link
// must not reopen a drawer belonging to the tab you just left.
export const privacyTabPath = (tab, subjectId) =>
  `/privacy/${tab}${!subjectId || subjectId === SELF_SUBJECT_ID ? '' : `?subject=${subjectId}`}`;
