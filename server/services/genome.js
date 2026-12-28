import { noteReadinessChanged } from './readinessSignal.js';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { atomicWrite, PATHS, ensureDir, pathExists, safeJSONParse, tryReadFile, tryReadFileStrict, unlinkGuarded, unreadableStoreError } from '../lib/fileUtils.js';
import { createFileWriteQueue } from '../lib/fileWriteQueue.js';
import { isPlainObject, ownRecord } from '../lib/objects.js';
import { withBackupAssetPublication } from '../lib/backupSnapshotBoundary.js';
import { CURATED_MARKERS, MARKER_CATEGORIES, classifyGenotype, formatGenotype, resolveApoeHaplotype } from '../lib/curatedGenomeMarkers.js';

const GENOME_DIR = PATHS.meatspace;
const RAW_FILE = join(GENOME_DIR, 'genome-raw.txt');
const META_FILE = join(GENOME_DIR, 'genome.json');
const NO_GENOME_ERROR = 'No genome data uploaded. Upload a genome file first.';
const GENOME_CHANGED_ERROR = 'Genome data changed. Refresh and try again.';

// In-memory index: Map<rsid, { chromosome, position, genotype }>
let snpIndex = null;
let indexBuiltAt = 0;
let genomeRevision = 0;
const INDEX_TTL_MS = 60 * 60 * 1000; // 1 hour cache

// Serializes every load→mutate→save cycle on META_FILE so overlapping writers cannot drop each other's changes.
const queueMetaWrite = createFileWriteQueue();

function invalidateSnpIndex() {
  genomeRevision++;
  snpIndex = null;
  indexBuiltAt = 0;
}

const DEFAULT_META = {
  uploaded: false,
  uploadedAt: null,
  filename: null,
  snpCount: 0,
  build: null,
  savedMarkers: {},
  lastScanAt: null
};

async function ensureGenomeDir() {
  await ensureDir(GENOME_DIR);
}

// Deep clone: a shallow spread would hand every caller DEFAULT_META.savedMarkers.
const freshMeta = () => structuredClone(DEFAULT_META);

const parseMeta = (raw) => {
  const parsed = safeJSONParse(raw, null, { allowArray: false });
  return isPlainObject(parsed) ? parsed : null;
};

// Only ENOENT is a genuinely absent file. An unreadable or malformed one is
// served as defaults for display (`forWrite` false), but a mutation loads with
// `forWrite` and refuses, and saveMeta refuses to persist over it, so saved
// markers and the upload flag are never replaced by a failed read.
async function loadMeta({ forWrite = false } = {}) {
  await ensureGenomeDir();
  const { ok, value: raw } = await tryReadFileStrict(META_FILE);
  if (ok && raw === null) return freshMeta();
  const parsed = ok ? parseMeta(raw) : null;
  if (parsed) return parsed;
  console.error('❌ Genome metadata is unreadable or malformed');
  if (forWrite) throw unreadableStoreError(META_FILE);
  return freshMeta();
}

async function assertMetaWritable() {
  const { ok, value } = await tryReadFileStrict(META_FILE);
  if (!ok || (value !== null && !parseMeta(value))) throw unreadableStoreError(META_FILE);
}

async function saveMeta(meta) {
  await ensureGenomeDir();
  await assertMetaWritable();
  await atomicWrite(META_FILE, meta, { mode: 0o600 });
  noteReadinessChanged();
}

/**
 * Parse a 23andMe-format TSV genome file into a Map.
 * Format: rsid \t chromosome \t position \t genotype
 * Lines starting with # are comments/headers.
 */
export function parseGenomeFile(content) {
  const index = new Map();
  let build = null;
  const lines = content.split('\n');

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;

    // Extract build info from header comments
    if (trimmed.startsWith('#')) {
      if (trimmed.includes('build 36')) build = 'Build 36';
      else if (trimmed.includes('build 37')) build = 'Build 37';
      else if (trimmed.includes('build 38') || trimmed.includes('GRCh38')) build = 'Build 38';
      continue;
    }

    const parts = trimmed.split('\t');
    if (parts.length < 4) continue;

    const [rsid, chromosome, position, genotype] = parts;
    if (!rsid.startsWith('rs') && !rsid.startsWith('i')) continue;

    index.set(rsid, {
      chromosome,
      position,
      genotype: genotype.trim()
    });
  }

  return { index, build };
}

/**
 * Build or return the in-memory SNP index from the raw genome file.
 * Cached for INDEX_TTL_MS (1 hour).
 */
export async function getSnpIndex() {
  if (snpIndex && (Date.now() - indexBuiltAt < INDEX_TTL_MS)) {
    return snpIndex;
  }

  const revision = genomeRevision;
  const content = await tryReadFile(RAW_FILE);
  // A read opened before deletion, replacement, or restore must not repopulate the index.
  if (revision !== genomeRevision) return snpIndex;
  if (!content) {
    snpIndex = null;
    return null;
  }

  const { index } = parseGenomeFile(content);
  snpIndex = index;
  indexBuiltAt = Date.now();
  console.log(`🧬 Genome index built: ${index.size} SNPs cached`);
  return index;
}

/**
 * Upload and store a genome file.
 * Validates TSV format, saves raw file, builds index, saves metadata.
 */
export async function uploadGenome(content, filename) {
  await ensureGenomeDir();

  const { index, build } = parseGenomeFile(content);
  if (index.size < 100) {
    return { error: 'File does not appear to be a valid 23andMe genome export (too few SNPs found)' };
  }

  // The raw file and the metadata that names it are one backup workflow (#9982).
  return withBackupAssetPublication(() => storeGenome(content, filename, index, build));
}

function storeGenome(content, filename, index, build) {
  return queueMetaWrite(() => storeGenomeUnqueued(content, filename, index, build));
}

async function storeGenomeUnqueued(content, filename, index, build) {
  // Refuse before replacing the raw file: the metadata that names it cannot be saved.
  await assertMetaWritable();

  // Save raw file
  await atomicWrite(RAW_FILE, content, { mode: 0o600 });

  // Cache the index
  genomeRevision++;
  snpIndex = index;
  indexBuiltAt = Date.now();

  // Save metadata
  const meta = await loadMeta({ forWrite: true });
  meta.uploaded = true;
  meta.uploadedAt = new Date().toISOString();
  meta.filename = filename;
  meta.snpCount = index.size;
  meta.build = build || 'Unknown';
  await saveMeta(meta);

  console.log(`🧬 Genome uploaded: ${index.size} SNPs, ${build || 'unknown build'}`);

  return {
    snpCount: index.size,
    build: build || 'Unknown',
    filename
  };
}

/**
 * Get genome summary: upload status, stats, and saved marker counts.
 */
export async function getGenomeSummary() {
  const meta = await loadMeta();
  if (!meta.uploaded) {
    return { uploaded: false };
  }

  const savedMarkers = Object.values(meta.savedMarkers || {});
  const statusCounts = { beneficial: 0, typical: 0, concern: 0, major_concern: 0, not_found: 0 };
  for (const marker of savedMarkers) {
    if (statusCounts[marker.status] !== undefined) {
      statusCounts[marker.status]++;
    }
  }

  return {
    uploaded: true,
    uploadedAt: meta.uploadedAt,
    filename: meta.filename,
    snpCount: meta.snpCount,
    build: meta.build,
    markerCount: savedMarkers.length,
    statusCounts,
    lastScanAt: meta.lastScanAt,
    savedMarkers: meta.savedMarkers
  };
}

/**
 * Scan all curated markers against the genome, classify genotypes, and auto-save results.
 */
export async function scanCuratedMarkers() {
  const revision = genomeRevision;
  const index = await getSnpIndex();
  if (!index) {
    return { error: NO_GENOME_ERROR };
  }

  return queueMetaWrite(() => scanWithIndex(index, revision));
}

async function scanWithIndex(index, revision) {
  const meta = await loadMeta({ forWrite: true });
  if (meta.uploaded !== true || !(await pathExists(RAW_FILE))) return { error: NO_GENOME_ERROR };
  if (revision !== genomeRevision) return { error: GENOME_CHANGED_ERROR };
  const results = [];

  for (const marker of CURATED_MARKERS) {
    const snp = index.get(marker.rsid);
    const genotype = snp ? formatGenotype(snp.genotype) : null;
    const status = snp ? classifyGenotype(marker, snp.genotype) : 'not_found';
    const implication = marker.implications[status] || '';

    // Check if already saved (by rsid match)
    const existingEntry = Object.entries(meta.savedMarkers || {}).find(([, m]) => m.rsid === marker.rsid);
    const id = existingEntry ? existingEntry[0] : randomUUID();

    const savedMarker = {
      rsid: marker.rsid,
      genotype,
      chromosome: snp?.chromosome || '',
      position: snp?.position || '',
      status,
      category: marker.category,
      gene: marker.gene,
      name: marker.name,
      description: marker.description,
      implications: implication,
      notes: existingEntry ? existingEntry[1].notes : '',
      references: existingEntry ? existingEntry[1].references : [],
      savedAt: existingEntry ? existingEntry[1].savedAt : new Date().toISOString()
    };

    meta.savedMarkers[id] = savedMarker;
    results.push({ id, ...savedMarker });
  }

  // Resolve composite APOE haplotype from rs429358 (ε4) + rs7412 (ε2)
  const rs429358snp = index.get('rs429358');
  const rs7412snp = index.get('rs7412');
  if (rs429358snp && rs7412snp) {
    const apoeResult = resolveApoeHaplotype(rs429358snp.genotype, rs7412snp.genotype);
    if (apoeResult) {
      const existingApoe = Object.entries(meta.savedMarkers || {}).find(([, m]) => m.rsid === 'apoe_haplotype');
      const apoeId = existingApoe ? existingApoe[0] : randomUUID();

      const apoeMarker = {
        rsid: 'apoe_haplotype',
        genotype: apoeResult.haplotype,
        chromosome: '19',
        position: '',
        status: apoeResult.status,
        category: 'cognitive_decline',
        gene: 'APOE',
        name: `APOE Haplotype: ${apoeResult.haplotype}`,
        description: `Composite APOE genotype determined from rs429358 (ε4) and rs7412 (ε2). Population frequency: ${apoeResult.frequency}. Alzheimer's risk: ${apoeResult.riskMultiplier} vs ε3/ε3 baseline.`,
        implications: apoeResult.implication,
        notes: existingApoe ? existingApoe[1].notes : '',
        references: existingApoe ? existingApoe[1].references : [],
        savedAt: existingApoe ? existingApoe[1].savedAt : new Date().toISOString()
      };

      meta.savedMarkers[apoeId] = apoeMarker;
      results.push({ id: apoeId, ...apoeMarker });
    }
  }

  meta.lastScanAt = new Date().toISOString();
  await saveMeta(meta);

  console.log(`🧬 Curated scan complete: ${results.length} markers classified`);

  return {
    markers: results,
    categories: MARKER_CATEGORIES,
    scannedAt: meta.lastScanAt
  };
}

/**
 * Search for a single SNP by rsid in the genome data.
 */
export async function searchSNP(rsid) {
  const index = await getSnpIndex();
  if (!index) {
    return { found: false, error: 'No genome data uploaded' };
  }

  const snp = index.get(rsid);
  if (!snp) {
    return { found: false, rsid };
  }

  // Check if this SNP is in our curated list
  const curatedMarker = CURATED_MARKERS.find(m => m.rsid === rsid);
  const genotype = formatGenotype(snp.genotype);

  return {
    found: true,
    rsid,
    chromosome: snp.chromosome,
    position: snp.position,
    genotype,
    curated: !!curatedMarker,
    gene: curatedMarker?.gene || null,
    name: curatedMarker?.name || null,
    category: curatedMarker?.category || null,
    status: curatedMarker ? classifyGenotype(curatedMarker, snp.genotype) : null,
    description: curatedMarker?.description || null,
    implications: curatedMarker ? (curatedMarker.implications[classifyGenotype(curatedMarker, snp.genotype)] || '') : null
  };
}

/**
 * Save a custom marker to the genome metadata.
 */
export async function saveMarker(data) {
  // Resolve the genotype first: a cold index parse must not hold up the write queue.
  const revision = genomeRevision;
  let genotype = data.genotype || null;
  let chromosome = data.chromosome || '';
  let position = data.position || '';

  if (!genotype) {
    const index = await getSnpIndex();
    if (index) {
      const snp = index.get(data.rsid);
      if (snp) {
        genotype = formatGenotype(snp.genotype);
        chromosome = snp.chromosome;
        position = snp.position;
      }
    }
  }

  return queueMetaWrite(async () => {
    const meta = await loadMeta({ forWrite: true });
    if (meta.uploaded !== true) return { error: NO_GENOME_ERROR };
    if (revision !== genomeRevision) return { error: GENOME_CHANGED_ERROR };
    const id = randomUUID();
    const marker = {
      rsid: data.rsid,
      genotype,
      chromosome,
      position,
      status: data.status || 'typical',
      category: data.category,
      gene: data.gene || '',
      name: data.name,
      description: data.description || '',
      implications: data.implications || '',
      notes: data.notes || '',
      references: data.references || [],
      savedAt: new Date().toISOString()
    };

    meta.savedMarkers[id] = marker;
    await saveMeta(meta);
    console.log('🧬 Marker saved');

    return { id, ...marker };
  });
}

/**
 * Update notes on a saved marker.
 */
export async function updateMarkerNotes(id, notes) {
  return queueMetaWrite(async () => {
    const meta = await loadMeta({ forWrite: true });
    const marker = ownRecord(meta.savedMarkers, id);
    if (meta.uploaded !== true || !marker) {
      return { error: 'Marker not found' };
    }

    marker.notes = notes;
    await saveMeta(meta);
    console.log('🧬 Marker notes updated');

    return { id, ...marker };
  });
}

/**
 * Delete a saved marker.
 */
export async function deleteMarker(id) {
  let removedRsid = null;
  const result = await queueMetaWrite(async () => {
    const meta = await loadMeta({ forWrite: true });
    const marker = ownRecord(meta.savedMarkers, id);
    if (meta.uploaded !== true || !marker) {
      return { error: 'Marker not found' };
    }

    removedRsid = marker.rsid;
    delete meta.savedMarkers[id];
    await saveMeta(meta);
    console.log('🧬 Marker deleted');

    return { success: true };
  });

  if (result.error) return result;

  if (removedRsid) {
    // Lazy-import identity dependencies so ordinary genome reads do not load them.
    const { isChronotypeMarker, isLongevityMarker } = await import('./identity/markers.js');
    if (isChronotypeMarker(removedRsid)) {
      const { deriveChronotype } = await import('./identity/chronotype.js');
      await deriveChronotype();
    }
    if (isLongevityMarker(removedRsid)) {
      const { deriveLongevity } = await import('./identity/longevity.js');
      await deriveLongevity();
    }
  }

  const { clearInsightsNarrativeAfterDelete } = await import('./insightsNarrativeCache.js');
  await clearInsightsNarrativeAfterDelete('genome marker');

  return result;
}

/**
 * Delete raw genome data and re-derive identity without genetic inputs.
 */
export async function deleteGenome() {
  // Load the rare deletion dependencies here: ordinary genome reads must not
  // instantiate the identity services (which themselves read genome summaries).
  const { deriveChronotype } = await import('./identity/chronotype.js');
  const { deriveLongevity } = await import('./identity/longevity.js');
  const { mutateGoals } = await import('./identity/store.js');
  const { clearCrossDomainNarrative } = await import('./insightsService.js');
  const { stripGenomeFromSnapshots } = await import('./timeCapsule.js');
  const { purgeStoredRunsBySource } = await import('./privacy/runPurge.js');
  const { clearGenomeDerivedSex } = await import('./meatspace/meatspace.js');

  // Raw data and every derived identity snapshot share one backup lease, so a
  // backup cannot capture a deleted genome alongside its cached genetic markers.
  await withBackupAssetPublication(async () => {
    // Erase derived data first. A failed read/write must leave the source genome
    // available, rather than delete it while retaining cached genetic conclusions.
    // Recompute recommendations and scores while preserving behavioral inputs.
    await deriveChronotype({ withoutGenetics: true });
    await deriveLongevity(undefined, { withoutGenetics: true });
    // setBirthDate also caches these genetic adjustments in the local goals
    // document. Keep the actual goals and birth date, including MortalLoom data.
    await mutateGoals(goals => {
      goals.lifeExpectancy = null;
      goals.timeHorizons = null;
      // Advance the document clock so the explicit clears win a peer's LWW merge.
      goals.updatedAt = new Date().toISOString();
      return goals;
    }, { localOnly: true });
    await clearGenomeDerivedSex();
    await queueMetaWrite(() => clearCrossDomainNarrative(() => stripGenomeFromSnapshots(async () => {
      await purgeStoredRunsBySource('insights-narrative', { runsPath: PATHS.runs });
      await unlinkGuarded(RAW_FILE).catch(error => { if (error.code !== 'ENOENT') throw error; });
      invalidateSnpIndex();
      await unlinkGuarded(META_FILE).catch(error => { if (error.code !== 'ENOENT') throw error; });
    })));
  });
  noteReadinessChanged();
  console.log('🧬 Genome data deleted');

  return { success: true };
}
