/**
 * Verify a pinned Hugging Face snapshot against its immutable Hub file listing.
 * Save the listing alongside the cache so subsequent checks work offline.
 */

import { promises as fs } from 'node:fs';
import { dirname, join } from 'node:path';
import { atomicWrite } from '../lib/fileCore.js';
import {
  findHfSnapshot, isHfCommit, isSafeHfRepoRelativePath, repairCachedFile, verifyHfSnapshotFiles,
} from '../lib/hfCache.js';
import { isHfRepoId } from '../lib/modelScanTarget.js';
import { createSingleFlight } from '../lib/singleFlight.js';
import { getHfToken } from './hfToken.js';

const HF_ORIGIN = 'https://huggingface.co';
const listings = createSingleFlight();

function validListing(files) {
  return Array.isArray(files) && files.length > 0
    && files.every(file => isSafeHfRepoRelativePath(file?.name) && !/[:\u0000]/.test(file.name)
      && Number.isSafeInteger(file.size) && file.size >= 0)
    && new Set(files.map(file => file.name)).size === files.length;
}

async function fetchListing(repo, revision) {
  const url = new URL(`/api/models/${repo}/tree/${revision.toLowerCase()}?recursive=true`, HF_ORIGIN);
  const token = await getHfToken();
  const headers = token ? { Authorization: `Bearer ${token}` } : {};
  const signal = AbortSignal.timeout(15_000);
  const visited = new Set();
  const files = [];
  let page = url;
  while (page) {
    // Pagination is remote data. Keep the token on this exact Hub endpoint.
    if (page.origin !== HF_ORIGIN || page.pathname !== url.pathname || visited.has(page.href)) return null;
    visited.add(page.href);
    const response = await fetch(page, { headers, signal, redirect: 'error' });
    if (!response.ok) {
      await response.body?.cancel();
      return null;
    }
    const entries = await response.json();
    if (!Array.isArray(entries)) return null;
    for (const entry of entries) {
      if (entry?.type === 'directory') continue;
      if (entry?.type !== 'file' || typeof entry.path !== 'string') return null;
      files.push({ name: entry.path, size: entry.size });
    }
    const next = response.headers.get('link')?.match(/<([^>]+)>\s*;\s*rel="next"/i)?.[1];
    page = next ? new URL(next, page) : null;
  }
  return validListing(files) ? files : null;
}

function readListing(repo, revision, snapshotPath) {
  const manifest = join(dirname(dirname(snapshotPath)), `.portos-files-v1.${revision.toLowerCase()}.json`);
  return listings.run(manifest, async () => {
    const saved = await fs.readFile(manifest, 'utf8').then(JSON.parse).catch(() => null);
    if (validListing(saved)) return saved;
    const listing = await fetchListing(repo, revision).catch(() => null);
    if (listing) await atomicWrite(manifest, listing, { mode: 0o600 }).catch(() => {});
    return listing;
  });
}

export async function verifyPinnedHfCache(repoId, { revision, only = [], integrity = false, deep = false } = {}) {
  const base = { repoId, status: 'missing', cached: false, checkedDeep: deep, snapshotPath: null, sizeBytes: 0, missingFileCount: 0, files: [] };
  if (!isHfRepoId(repoId) || !isHfCommit(revision)) return base;
  const snapshotPath = await findHfSnapshot(repoId, revision);
  if (!snapshotPath) return base;
  const listing = await readListing(repoId, revision, snapshotPath);
  if (!listing) return { ...base, snapshotPath, status: 'unverified' };
  const wanted = new Set(only);
  // Match hf_download_repo.py: only whole-snapshot pulls omit housekeeping files.
  const selected = listing.filter(file => wanted.size ? wanted.has(file.name) : !file.name.startsWith('.huggingface/'));
  if (!selected.length || selected.length < wanted.size) return { ...base, snapshotPath, status: 'unverified' };
  const files = await verifyHfSnapshotFiles(snapshotPath, selected, { integrity, deep });
  const missingFileCount = files.filter(file => file.reason === 'missing-blob' || file.reason === 'size-mismatch').length;
  const status = missingFileCount > 0 ? 'partial' : files.every(file => file.ok) ? 'ok' : 'bad';
  const sizeBytes = files.reduce((sum, file) => sum + (file.ok ? file.sizeBytes : 0), 0);
  return { ...base, status, cached: status === 'ok', snapshotPath, files, sizeBytes, missingFileCount };
}

export async function repairPinnedHfCache(repoId, { revision, only, deep = false }) {
  const { snapshotPath, status, files } = await verifyPinnedHfCache(repoId, { revision, only, integrity: true, deep });
  const deleted = [];
  for (const file of files) {
    if (!file.ok && await repairCachedFile(file.path, { snapshotPath })) deleted.push(file.name);
  }
  return { repoId, status, deleted };
}
