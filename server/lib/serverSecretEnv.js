/** Project the ambient server environment for subprocesses by removing server-held secrets. */

import { CREDENTIALS } from './credentialRegistry.js';

export const CLI_PROVIDER_AUTH_RULES = Object.freeze({
  claude: {
    keys: ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX'],
    prefixes: ['CLAUDE_CODE_', 'CLAUDE_'],
  },
  codex: { keys: ['OPENAI_API_KEY', 'OPENAI_BASE_URL', 'OPENAI_API_BASE'], prefixes: [] },
  agy: { keys: ['GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GOOGLE_GENAI_API_KEY'], prefixes: ['GEMINI_CLI_'] },
  grok: { keys: ['XAI_API_KEY', 'GROK_API_KEY'], prefixes: [] },
  kimi: { keys: ['KIMI_API_KEY', 'MOONSHOT_API_KEY'], prefixes: [] },
  cursor: { keys: ['CURSOR_API_KEY'], prefixes: [] },
  // Hermes keeps its credentials in its own `$HERMES_HOME/.env`; only the home selector crosses.
  hermes: { keys: ['HERMES_HOME'], prefixes: [] },
});

// Server-held secrets a non-agent child (managed app, deploy.sh, third-party
// install script) must not inherit: the vault key, database credentials, PortOS
// session tokens, the credentials PortOS keeps in its private store and AI
// provider credentials. Managed apps receive their own configured variables
// through explicit env overlays, not through ambient server state.
const SERVER_SECRET_ENV_KEYS = new Set([
  'PRIVACY_VAULT_KEY', 'ARTIFICIAL_ANALYSIS_API_KEY', 'HUGGING_FACE_HUB_TOKEN',
  ...CREDENTIALS.filter((credential) => credential.privateStore).flatMap((credential) => credential.envVars),
  ...Object.values(CLI_PROVIDER_AUTH_RULES).flatMap((rule) => rule.keys),
]);
const SERVER_SECRET_ENV_PATTERNS = [
  /^PG[A-Z]+$/,
  /^PORTOS_[A-Z_]*(TOKEN|KEY|PASSWORD|SECRET)$/,
  /^(ANTHROPIC|CLAUDE|OPENAI|GEMINI|XAI|GROK|KIMI|MOONSHOT|CURSOR|NVIDIA|OPENROUTER|CIVITAI|HF)_[A-Z_]*(API_KEY|AUTH_TOKEN|TOKEN)$/,
];

// The scrub drops every PG* name, so each database child names what it needs
// back. Libpq routing variables (PGHOSTADDR, PGSERVICE, PGSERVICEFILE,
// PGOPTIONS) are on no list: they would redirect an explicit -h/-p connection.
export const LIBPQ_TLS_AUTH_ENV = Object.freeze([
  'PGSSLMODE', 'PGSSLNEGOTIATION', 'PGSSLROOTCERT', 'PGSSLCERT', 'PGSSLKEY', 'PGSSLCERTMODE', 'PGSSLCRL', 'PGSSLCRLDIR',
  'PGSSLSNI', 'PGSSLMINPROTOCOLVERSION', 'PGSSLMAXPROTOCOLVERSION', 'PGPASSFILE', 'PGREQUIREAUTH', 'PGREQUIREPEER',
  'PGCHANNELBINDING', 'PGGSSENCMODE', 'PGGSSDELEGATION', 'PGGSSLIB', 'PGKRBSRVNAME',
]);
// Read by docker-compose.yml interpolation; PGPORT_DOCKER is never scrubbed.
export const COMPOSE_DB_ENV = Object.freeze(['PGUSER', 'PGDATABASE', 'PGPASSWORD']);
// db.sh resolves these from the environment ahead of .env (readDbCliConfig.cjs),
// and runs pg_ctl against PGDATA where no service manager owns the cluster.
export const DB_SCRIPT_ENV = Object.freeze([...LIBPQ_TLS_AUTH_ENV, ...COMPOSE_DB_ENV, 'PGMODE', 'PGHOST', 'PGPORT', 'PGDATA']);

// Matched case-insensitively: Windows treats `PgPassword` as `PGPASSWORD`.
const isServerSecretEnvKey = (key, keep) => {
  const name = key.toUpperCase();
  return !keep.some((kept) => kept.toUpperCase() === name)
    && (SERVER_SECRET_ENV_KEYS.has(name) || SERVER_SECRET_ENV_PATTERNS.some((pattern) => pattern.test(name)));
};

/** Names present in `env` that `withoutServerSecretsEnv` would remove. */
export function serverSecretEnvKeys(env = process.env, { keep = [] } = {}) {
  return Object.keys(env || {}).filter((key) => isServerSecretEnvKey(key, keep));
}

/**
 * Copy of `env` minus server-held secrets, for children that are not AI CLIs
 * (those use `buildSafeCliBaseEnv`). `keep` exempts names the child needs by
 * design, such as the Codex image agent's own provider key.
 */
export function withoutServerSecretsEnv(env = process.env, { keep = [] } = {}) {
  return Object.fromEntries(
    Object.entries(env || {}).filter(([key]) => !isServerSecretEnvKey(key, keep)),
  );
}
