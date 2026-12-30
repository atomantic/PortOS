/**
 * Scoped `mu1_` credentials that let a local managed app use the managed untrusted-content API.
 *
 * Storage: `file-primary` (`data/managed-untrusted-credentials.json`) — machine-local,
 * never federated. Bounded credential digests (sha256, no plaintext), each with the
 * sources, actor presets and repo-scan permission the owner granted and an expiry;
 * no relations, sync cursors or tombstones. Empty schema-1 seed in `data.reference/`;
 * backups keep it as a credential record (restored at mode 0600). Every request
 * re-reads the file, so a revoke or restore takes effect on the next call.
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { writeSecureJson } from '../lib/secureAuthStore.js';
import { createFileWriteQueue } from '../lib/fileWriteQueue.js';
import { ServerError } from '../lib/errorHandler.js';
import { dataPath } from '../lib/paths.js';
import { browserRequestRefusal, isLocalConnection } from '../../lib/portosAuthCore.js';
import { isRemoteRequest } from '../lib/requestOrigin.js';
import {
  MANAGED_UNTRUSTED_MAX_CREDENTIALS, MANAGED_UNTRUSTED_TOKEN_PATTERN,
  managedUntrustedCredentialDocumentSchema, managedUntrustedCredentialSchema,
} from '../lib/managedUntrustedValidation.js';

const MAX_DOCUMENT_BYTES = 131072;
const DAY_MS = 86_400_000;
const hash = token => createHash('sha256').update(token).digest('hex');
const fail = (message, status = 409) => new ServerError(message, { status, code: 'MANAGED_UNTRUSTED_UNAVAILABLE' });
const publicCredential = ({ digest: _digest, ...record }) => record;

export function createManagedUntrustedCredentialStore({ path, getApp, now = Date.now }) {
  const queue = createFileWriteQueue();
  const read = async () => {
    const metadata = await stat(path).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
    if (!metadata) return { schemaVersion: 1, credentials: [] };
    if (metadata.size > MAX_DOCUMENT_BYTES) throw fail('Managed untrusted-content credential store exceeds its bound.');
    const document = await readFile(path, 'utf8').then(JSON.parse).catch(() => { throw fail('Managed untrusted-content credential store is unreadable.'); });
    const result = managedUntrustedCredentialDocumentSchema.safeParse(document);
    if (!result.success || new Set(result.data.credentials.map(c => c.appId)).size !== result.data.credentials.length) {
      throw fail('Managed untrusted-content credential store is incompatible.');
    }
    return result.data;
  };
  const write = async document => {
    const text = JSON.stringify(managedUntrustedCredentialDocumentSchema.parse(document));
    if (Buffer.byteLength(text) > MAX_DOCUMENT_BYTES) throw fail('Managed untrusted-content credential capacity reached.');
    await writeSecureJson(path, text);
  };
  const requireApp = async appId => {
    const app = await getApp(appId);
    if (!app || app.archived) throw fail('Managed app is unavailable.', 403);
  };

  /** The live grant for `token`, or a 401. Checks the app, the digest and the expiry on every call. */
  async function authenticate(token) {
    if (typeof token !== 'string' || !MANAGED_UNTRUSTED_TOKEN_PATTERN.test(token)) throw fail('Managed app credential required.', 401);
    const digest = Buffer.from(hash(token), 'hex');
    const record = (await read()).credentials.find(entry => timingSafeEqual(Buffer.from(entry.digest, 'hex'), digest));
    if (!record || record.expiresAt <= now()) throw fail('Managed app credential expired or revoked.', 401);
    await requireApp(record.appId);
    return { appId: record.appId, sources: record.sources, actorPresets: record.actorPresets, repoScan: record.repoScan, expiresAt: record.expiresAt };
  }

  /** Issue (or rotate) the app's credential. The plaintext token is returned once and never stored. */
  async function provision(appId, input) {
    const value = managedUntrustedCredentialSchema.parse(input);
    await requireApp(appId);
    return queue(async () => {
      const document = await read();
      const existing = document.credentials.find(entry => entry.appId === appId) || null;
      if (value.expectedCreatedAt !== undefined) {
        const currentCreatedAt = existing?.createdAt ?? null;
        if (currentCreatedAt !== value.expectedCreatedAt) {
          const message = value.expectedCreatedAt === null
            ? 'A credential for this app already exists. Refresh to review and confirm rotation.'
            : existing
              ? 'This app’s credential changed in another session. Refresh to review current scopes before rotating.'
              : 'This app’s credential was revoked in another session. Refresh before issuing a new credential.';
          throw new ServerError(message, {
            status: 409,
            code: 'MANAGED_UNTRUSTED_CREDENTIAL_CONFLICT',
            context: { current: existing ? publicCredential(existing) : null },
          });
        }
      }
      const token = `mu1_${randomBytes(32).toString('hex')}`;
      const createdAt = existing ? Math.max(now(), existing.createdAt + 1) : now();
      const record = {
        appId, digest: hash(token), sources: [...new Set(value.sources)], actorPresets: [...new Set(value.actorPresets ?? [])],
        repoScan: value.repoScan === true, createdAt, expiresAt: createdAt + value.ttlDays * DAY_MS,
      };
      document.credentials = document.credentials.filter(entry => entry.appId !== appId);
      if (document.credentials.length >= MANAGED_UNTRUSTED_MAX_CREDENTIALS) throw fail('Managed untrusted-content credential capacity reached.');
      document.credentials.push(record);
      await write(document);
      console.log(`🔑 Issued managed untrusted-content credential for app ${appId}`);
      return { ...publicCredential(record), credential: token };
    });
  }

  async function revoke(appId) {
    return queue(async () => {
      const document = await read();
      const before = document.credentials.length;
      document.credentials = document.credentials.filter(entry => entry.appId !== appId);
      await write(document);
      if (document.credentials.length !== before) console.log(`🔒 Revoked managed untrusted-content credential for app ${appId}`);
      return { revoked: true };
    });
  }

  return {
    authenticate, provision, revoke,
    listCredentials: async () => (await read()).credentials.map(publicCredential),
  };
}

let store;
export function getManagedUntrustedCredentialStore() {
  store ??= createManagedUntrustedCredentialStore({
    path: dataPath('managed-untrusted-credentials.json'),
    getApp: async appId => (await import('./apps.js')).getAppById(appId),
  });
  return store;
}

/**
 * The global auth gate's branch for `/api/managed-untrusted/v1`. Like the
 * managed-visitor namespace it runs before the global browser guard, so it
 * applies the remote, cross-origin and DNS-rebinding checks itself. Only a
 * `mu1_` bearer is accepted: an operator session, the agent key, a peer
 * credential or a managed-visitor `mv1_` token is a 401 here.
 */
export async function authenticateManagedUntrustedRequest(req, credentials = getManagedUntrustedCredentialStore()) {
  if (isRemoteRequest(req) || !isLocalConnection(req.socket?.remoteAddress, req.headers) || browserRequestRefusal(req)) {
    throw new ServerError('Managed untrusted-content API requires a local same-origin caller.', { status: 403, code: 'MANAGED_UNTRUSTED_LOCAL_ONLY' });
  }
  const match = /^Bearer (mu1_[a-f0-9]{64})$/.exec(req.headers.authorization ?? '');
  return credentials.authenticate(match?.[1]);
}
