import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtemp, rm, writeFile, readdir, readFile, mkdir, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from '../lib/http/index.js';
import { makePathsProxy, mockTestIdentity } from '../lib/mockPathsDataRoot.js';
import { request } from '../lib/testHelper.js';

// --- Minimal ZIP fixture builder (mirrors lib/zipStream.test.js) -----------
const LOCAL_SIG = 0x04034b50;
const CENTRAL_SIG = 0x02014b50;

function buildEntry(name, payload) {
  const nameBuf = Buffer.from(name, 'utf-8');
  const header = Buffer.alloc(30);
  header.writeUInt32LE(LOCAL_SIG, 0);
  header.writeUInt16LE(20, 4);
  header.writeUInt16LE(0, 6);
  header.writeUInt16LE(0, 8);            // stored (no compression)
  header.writeUInt32LE(payload.length, 18);
  header.writeUInt32LE(payload.length, 22);
  header.writeUInt16LE(nameBuf.length, 26);
  header.writeUInt16LE(0, 28);
  return Buffer.concat([header, nameBuf, payload]);
}
function buildEocd() {
  const buf = Buffer.alloc(4);
  buf.writeUInt32LE(CENTRAL_SIG, 0);
  return buf;
}
const buildZip = (entries) =>
  Buffer.concat([...entries.map(([n, p]) => buildEntry(n, Buffer.isBuffer(p) ? p : Buffer.from(p))), buildEocd()]);

// Magic-byte payloads for asset extension sniffing.
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...Array(8).fill(0)]);
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, ...Array(8).fill(0)]);
const WAV = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WAVE'), Buffer.alloc(4)]);
const PDF = Buffer.concat([Buffer.from('%PDF-1.4'), Buffer.alloc(8)]);

let TMP;
let extractChatgptZip, makeAssetResolver, _importChatgptZip, sniffExtension, datAssetId;

describe('chatgptZipImport service', () => {
  beforeEach(async () => {
    TMP = await mkdtemp(join(tmpdir(), 'portos-cgptzip-'));
    const mod = await import('./chatgptZipImport.js');
    extractChatgptZip = mod.extractChatgptZip;
    makeAssetResolver = mod.makeAssetResolver;
    _importChatgptZip = mod.importChatgptZip;
    sniffExtension = mod.__test.sniffExtension;
    datAssetId = mod.__test.datAssetId;
  });
  afterEach(async () => { await rm(TMP, { recursive: true, force: true }); });

  const writeZip = async (entries) => {
    const p = join(TMP, 'export.zip');
    await writeFile(p, buildZip(entries));
    return p;
  };

  it.each([{ maxTotalBytes: 3 }, { maxEntries: 1 }])('rejects archive budget overflow and removes temporary assets: %j', async (limits) => {
    const zipPath = await writeZip([
      ['file-asset.dat', PNG], ['conversations.json', '[]'], ['conversations-1.json', '[]']
    ]);
    const assetDir = join(TMP, 'assets');
    await expect(extractChatgptZip(zipPath, { assetDir, ...limits })).rejects.toMatchObject({ status: 413 });
    expect(await readdir(assetDir)).toEqual([]);
  });

  it('bounds aggregate asset expansion and removes every partial file', async () => {
    const zipPath = await writeZip([['file-first.dat', PNG], ['file-second.dat', PNG]]);
    const assetDir = join(TMP, 'assets');
    await expect(extractChatgptZip(zipPath, { assetDir, maxAssetBytes: PNG.length + 1 }))
      .rejects.toMatchObject({ status: 413 });
    expect(await readdir(assetDir)).toEqual([]);
  });

  // Windows CI opens/closes `.part` handles slowly enough that cleanup ran
  // before the failed member's stream settled (#12701). A delayed open makes
  // that ordering deterministic.
  it('removes a failed member\'s partial file even when its open lands late', async () => {
    // Every stream the import opens, so the assertion waits for each handle
    // to close instead of racing whatever open/close is still pending.
    const streamsClosed = [];
    vi.resetModules();
    vi.doMock('../lib/fileUtils.js', async (importOriginal) => {
      const real = await importOriginal();
      return {
        ...real,
        createWriteStreamGuarded: async (p, o) => {
          await new Promise((r) => setTimeout(r, 50));
          const stream = await real.createWriteStreamGuarded(p, o);
          streamsClosed.push(new Promise((r) => stream.once('close', r)));
          return stream;
        },
      };
    });
    try {
      const { extractChatgptZip: extract } = await import('./chatgptZipImport.js');
      const zipPath = await writeZip([['file-first.dat', PNG], ['file-second.dat', PNG]]);
      const assetDir = join(TMP, 'assets');
      await expect(extract(zipPath, { assetDir, maxAssetBytes: PNG.length + 1 }))
        .rejects.toMatchObject({ status: 413 });
      await vi.waitFor(() => expect(streamsClosed).toHaveLength(2));
      await Promise.all(streamsClosed);
      expect(await readdir(assetDir)).toEqual([]);
    } finally {
      vi.doUnmock('../lib/fileUtils.js');
      vi.resetModules();
    }
  });

  describe('sniffExtension', () => {
    it('detects png/jpeg/wav/pdf from magic bytes', () => {
      expect(sniffExtension(PNG)).toBe('.png');
      expect(sniffExtension(JPEG)).toBe('.jpg');
      expect(sniffExtension(WAV)).toBe('.wav');
      expect(sniffExtension(PDF)).toBe('.pdf');
    });
    it('returns null for unrecognized bytes', () => {
      expect(sniffExtension(Buffer.from('not a known magic header here'))).toBe(null);
    });
  });

  describe('datAssetId', () => {
    it('strips path + .dat extension to the bare asset id', () => {
      expect(datAssetId('file-ABC123.dat')).toBe('file-ABC123');
      expect(datAssetId('nested/dir/file_DEADBEEF.dat')).toBe('file_DEADBEEF');
    });
    it('splits on backslashes too, so a Windows-style member reduces to a basename', () => {
      expect(datAssetId('a\\..\\..\\evil.dat')).toBe('evil');
      expect(datAssetId('nested\\dir\\file-ABC.dat')).toBe('file-ABC');
    });
  });

  describe('isSafeDatMember', () => {
    it('accepts plain and forward-slash-nested member names', async () => {
      const { isSafeDatMember } = (await import('./chatgptZipImport.js')).__test;
      expect(isSafeDatMember('file-ABC.dat')).toBe(true);
      expect(isSafeDatMember('chat/files/file-abc.dat')).toBe(true);
    });
    it('rejects backslash separators, NUL, and empty/dot ids', async () => {
      const { isSafeDatMember } = (await import('./chatgptZipImport.js')).__test;
      // A `\` is NOT a ZIP separator, so a name carrying one is malformed or
      // hostile — refused rather than normalized into an extracted file.
      expect(isSafeDatMember('a\\..\\..\\evil.dat')).toBe(false);
      expect(isSafeDatMember('files/..\\evil.dat')).toBe(false);
      expect(isSafeDatMember('bad\u0000name.dat')).toBe(false);
      expect(isSafeDatMember('.dat')).toBe(false);     // id becomes ''
      expect(isSafeDatMember('..dat')).toBe(false);    // id becomes '.'
      // Windows device names resolve to a device, not a file, whatever the ext.
      expect(isSafeDatMember('CON.dat')).toBe(false);
      expect(isSafeDatMember('files/lpt1.dat')).toBe(false);
      expect(isSafeDatMember('com10.dat')).toBe(true);  // only COM1-9 are reserved
      // Forward-slash components ARE directories: the basename is what's used,
      // so traversal components reduce away harmlessly.
      expect(isSafeDatMember('../../evil.dat')).toBe(true);
    });
  });

  describe('extFromName (fallback extension allowlist)', () => {
    it('accepts inert document/media extensions from the friendly name', async () => {
      const { extFromName } = (await import('./chatgptZipImport.js')).__test;
      expect(extFromName('photo.png')).toBe('.png');
      expect(extFromName('report.pdf')).toBe('.pdf');
      expect(extFromName('clip.WAV')).toBe('.wav');
      expect(extFromName('data.csv')).toBe('.csv');
    });
    it('rejects active-content extensions so the served file can never be executable', async () => {
      const { extFromName } = (await import('./chatgptZipImport.js')).__test;
      // These must fall through to null → caller writes `.bin` (octet-stream).
      for (const evil of ['x.html', 'x.htm', 'x.svg', 'x.xml', 'x.js', 'x.mjs', 'x.xhtml']) {
        expect(extFromName(evil)).toBe(null);
      }
      expect(extFromName('noext')).toBe(null);
    });
  });

  describe('extractChatgptZip', () => {
    it.skipIf(process.platform === 'win32')('creates private directories and extracted assets', async () => {
      const zipPath = await writeZip([
        ['conversations.json', '[]'],
        ['file-IMG.dat', PNG],
      ]);
      const assetDir = join(TMP, 'imports', 'assets');
      const { assets } = await extractChatgptZip(zipPath, { assetDir });

      expect((await stat(join(TMP, 'imports'))).mode & 0o777).toBe(0o700);
      expect((await stat(assetDir)).mode & 0o777).toBe(0o700);
      expect((await stat(join(assetDir, assets.get('file-IMG').file))).mode & 0o777).toBe(0o600);
    });

    it('extracts conversation shards + assets with sniffed extensions and friendly names', async () => {
      const zipPath = await writeZip([
        ['conversations-000.json', JSON.stringify([{ id: 'c1', title: 'A', mapping: {} }])],
        ['conversations-001.json', JSON.stringify([{ id: 'c2', title: 'B', mapping: {} }])],
        ['conversation_asset_file_names.json', JSON.stringify({ 'file-IMG.dat': 'photo.png' })],
        ['file-IMG.dat', PNG],
        ['file-SND.dat', WAV],
        ['chat.html', '<html>ignored</html>'],
        ['export_manifest.json', JSON.stringify({ export_files: [] })],
      ]);
      const { conversationFiles, assets, stats } = await extractChatgptZip(zipPath, { assetDir: join(TMP, 'assets') });

      expect(conversationFiles.length).toBe(2);
      expect(stats.assetCount).toBe(2);

      const img = assets.get('file-IMG');
      expect(img.file).toBe('file-IMG.png');
      expect(img.url).toBe('/data/brain-imports/file-IMG.png');
      expect(img.name).toBe('photo.png');        // friendly name from the map
      expect(img.mime).toBe('image/png');

      const snd = assets.get('file-SND');
      expect(snd.file).toBe('file-SND.wav');      // sniffed even with no map entry
      expect(snd.mime).toBe('audio/wav');

      // Files actually written to the served dir.
      const written = (await readdir(join(TMP, 'assets'))).sort();
      expect(written).toEqual(['file-IMG.png', 'file-SND.wav']);
      // chat.html / export_manifest.json were drained, not extracted.
      expect(written).not.toContain('chat.html');
    });

    it('streams a large multi-chunk asset to disk intact with the sniffed extension, leaving no .part temp', async () => {
      // A multi-MB asset forces the read stream to deliver the `.dat` member in
      // many chunks, exercising the stream-to-disk path (leading bytes sniffed,
      // the rest written without buffering) and the cross-chunk head capture.
      const bigPng = Buffer.concat([PNG, Buffer.alloc(5 * 1024 * 1024, 0x7a)]);
      const assetDir = join(TMP, 'assets');
      const zipPath = await writeZip([
        ['conversations-000.json', JSON.stringify([{ id: 'c1', title: 'A', mapping: {} }])],
        ['file-BIG.dat', bigPng],
      ]);
      const { assets, stats } = await extractChatgptZip(zipPath, { assetDir });

      expect(stats.assetCount).toBe(1);
      expect(assets.get('file-BIG').file).toBe('file-BIG.png');   // sniffed from leading bytes

      const written = (await readdir(assetDir)).sort();
      expect(written).toEqual(['file-BIG.png']);                  // renamed; no `.part` left behind
      const bytes = await readFile(join(assetDir, 'file-BIG.png'));
      expect(bytes.length).toBe(bigPng.length);                   // every chunk landed on disk
      expect(bytes.equals(bigPng)).toBe(true);                    // content intact end to end
    });

    it('falls back to the friendly-name extension when magic bytes are unknown', async () => {
      const zipPath = await writeZip([
        ['conversations-000.json', JSON.stringify([{ id: 'c1', title: 'A', mapping: {} }])],
        ['conversation_asset_file_names.json', JSON.stringify({ 'file-DOC.dat': 'report.csv' })],
        ['file-DOC.dat', 'col1,col2\n1,2\n'],
      ]);
      const { assets } = await extractChatgptZip(zipPath, { assetDir: join(TMP, 'assets') });
      expect(assets.get('file-DOC').file).toBe('file-DOC.csv');
    });

    it('cleans up the streamed temp file when the stream fails (corrupt asset-name map)', async () => {
      // The asset streams to a <id>.part temp before the name map is parsed; a
      // corrupt name map throws mid-stream, so the temp must be unlinked rather
      // than orphaned on disk (the new stream-to-disk cleanup path).
      const zipPath = await writeZip([
        ['conversations-000.json', JSON.stringify([{ id: 'c1', title: 'A', mapping: {} }])],
        ['file-IMG.dat', PNG],
        ['conversation_asset_file_names.json', 'this is { not valid json'],
      ]);
      const assetDir = join(TMP, 'assets');
      await expect(extractChatgptZip(zipPath, { assetDir })).rejects.toThrow();
      const written = await readdir(assetDir).catch(() => []);
      expect(written).toEqual([]);   // no <id>.part temp left behind
    });

    it('writes nothing outside the asset dir for a member whose name carries backslashes', async () => {
      // `a\..\..\evil.dat` is the classic Zip Slip shape. Two layers stand
      // between it and an escape: `zipStream.js` flattens separators and
      // `.`/`..` components as it decodes the header (so the consumer sees
      // `a/evil.dat` and extracts a harmless `evil.png` INSIDE the asset dir),
      // and `isSafeDatMember` refuses anything that still isn't a plain filename
      // before the temp file is opened. This pins the end-to-end outcome that
      // matters: whichever layer acts, no write lands outside `assetDir` on any
      // platform, and the rest of the import still succeeds.
      const assetDir = join(TMP, 'nest', 'assets');
      const zipPath = await writeZip([
        ['conversations-000.json', JSON.stringify([{ id: 'c1', title: 'A', mapping: {} }])],
        ['a\\..\\..\\evil.dat', PNG],
        ['file-OK.dat', JPEG],
      ]);
      const { conversationFiles, assets } = await extractChatgptZip(zipPath, { assetDir });

      expect(conversationFiles.length).toBe(1);
      expect(assets.get('file-OK').file).toBe('file-OK.jpg');
      // The hostile member was flattened to a basename and landed inside the
      // asset dir — never at `${TMP}/evil.png` or above it.
      expect((await readdir(assetDir)).sort()).toEqual(['evil.png', 'file-OK.jpg']);
      expect((await readdir(join(TMP, 'nest'))).sort()).toEqual(['assets']);
      expect((await readdir(TMP)).sort()).toEqual(['export.zip', 'nest']);
    });

    it('skips a .dat member whose name contains a NUL instead of failing the whole import', async () => {
      // A NUL survives the parser's sanitizer, and `createWriteStream` on such a
      // path errors — which used to reject the ENTIRE import. The member is now
      // skipped and the rest of the export still lands.
      const assetDir = join(TMP, 'assets');
      const zipPath = await writeZip([
        ['conversations-000.json', JSON.stringify([{ id: 'c1', title: 'A', mapping: {} }])],
        ['bad\u0000name.dat', PNG],
        ['file-OK.dat', JPEG],
      ]);
      const { conversationFiles, stats } = await extractChatgptZip(zipPath, { assetDir });
      expect(conversationFiles.length).toBe(1);
      expect(stats.assetCount).toBe(1);
      expect(await readdir(assetDir)).toEqual(['file-OK.jpg']);
    });

    it('skips a .dat member named after a Windows device instead of failing the import', async () => {
      const assetDir = join(TMP, 'assets');
      const zipPath = await writeZip([
        ['conversations-000.json', JSON.stringify([{ id: 'c1', title: 'A', mapping: {} }])],
        ['CON.dat', PNG],
        ['file-OK.dat', JPEG],
      ]);
      const { conversationFiles, stats } = await extractChatgptZip(zipPath, { assetDir });
      expect(conversationFiles.length).toBe(1);
      expect(stats.assetCount).toBe(1);
      expect(await readdir(assetDir)).toEqual(['file-OK.jpg']);
    });

    it('skips .dat members whose id degenerates to "" or "." rather than writing a dotfile', async () => {
      const assetDir = join(TMP, 'assets');
      const zipPath = await writeZip([
        ['conversations-000.json', JSON.stringify([{ id: 'c1', title: 'A', mapping: {} }])],
        ['..dat', PNG],   // id '.'
        ['.dat', PNG],    // id ''
      ]);
      const { stats } = await extractChatgptZip(zipPath, { assetDir });
      expect(stats.assetCount).toBe(0);
      expect(await readdir(assetDir)).toEqual([]);   // no `..png` / `.png` dotfiles
    });

    it('still extracts a normally-nested member such as chat/files/file-abc.dat', async () => {
      const assetDir = join(TMP, 'assets');
      const zipPath = await writeZip([
        ['conversations-000.json', JSON.stringify([{ id: 'c1', title: 'A', mapping: {} }])],
        ['chat/files/file-abc.dat', PNG],
      ]);
      const { assets, stats } = await extractChatgptZip(zipPath, { assetDir });
      expect(stats.assetCount).toBe(1);
      expect(assets.get('file-abc').file).toBe('file-abc.png');
      expect(await readdir(assetDir)).toEqual(['file-abc.png']);
    });

    it('cleans up already-written assets and throws a 400 when a conversation shard is corrupt JSON', async () => {
      const zipPath = await writeZip([
        ['conversations-000.json', '[{ "id": "c1", "title": "A", "mapping": {} '], // truncated → JSON.parse throws
        ['conversation_asset_file_names.json', JSON.stringify({ 'file-IMG.dat': 'photo.png' })],
        ['file-IMG.dat', PNG],
      ]);
      const assetDir = join(TMP, 'assets');
      await expect(extractChatgptZip(zipPath, { assetDir }))
        .rejects.toMatchObject({ status: 400, code: 'INVALID_CHATGPT_EXPORT' });
      // The asset written before the parse failure must not be orphaned.
      const written = await readdir(assetDir).catch(() => []);
      expect(written).toEqual([]);
    });

    it('marks a freshly-written asset created:true', async () => {
      const assetDir = join(TMP, 'assets');
      const zipPath = await writeZip([
        ['conversations-000.json', JSON.stringify([{ id: 'c1', title: 'A', mapping: {} }])],
        ['file-IMG.dat', PNG],
      ]);
      const { assets } = await extractChatgptZip(zipPath, { assetDir });
      expect(assets.get('file-IMG').created).toBe(true);
    });

    it('keeps (does not overwrite) an asset an earlier import already wrote, and marks it created:false', async () => {
      // Asset ids are content ids — the same `file-service://` id recurs across
      // separate exports of overlapping conversations. Simulate a prior
      // successful import having already written the served file.
      const assetDir = join(TMP, 'assets');
      await mkdir(assetDir, { recursive: true });
      await writeFile(join(assetDir, 'file-IMG.png'), 'earlier-import-bytes');

      const zipPath = await writeZip([
        ['conversations-000.json', JSON.stringify([{ id: 'c1', title: 'A', mapping: {} }])],
        ['file-IMG.dat', PNG],
      ]);
      const { assets } = await extractChatgptZip(zipPath, { assetDir });

      expect(assets.get('file-IMG').created).toBe(false);
      // The earlier import's bytes were left untouched, not overwritten by the
      // (different) bytes this run streamed.
      expect((await readFile(join(assetDir, 'file-IMG.png'), 'utf8'))).toBe('earlier-import-bytes');
    });

    it('a later failure in the SAME run never deletes an asset an EARLIER import owns (the reported data-loss bug)', async () => {
      // Reproduces the issue: import #1 succeeds and writes file-IMG.png. A
      // re-upload (import #2) reuses the same asset id but has a truncated
      // conversations shard, so it fails after extraction. The cleanup path
      // must remove nothing it didn't create — file-IMG.png must survive.
      const assetDir = join(TMP, 'assets');
      const firstZip = await writeZip([
        ['conversations-000.json', JSON.stringify([{ id: 'c1', title: 'A', mapping: {} }])],
        ['file-IMG.dat', PNG],
      ]);
      await extractChatgptZip(firstZip, { assetDir });
      expect(await readdir(assetDir)).toEqual(['file-IMG.png']);

      const secondZip = await writeZip([
        ['conversations-000.json', '[{ "id": "c1", "title": "A", "mapping": {} '], // truncated → throws
        ['file-IMG.dat', PNG],
      ]);
      await expect(extractChatgptZip(secondZip, { assetDir }))
        .rejects.toMatchObject({ status: 400, code: 'INVALID_CHATGPT_EXPORT' });

      // Import #1's asset survives the failed re-import's cleanup.
      expect(await readdir(assetDir)).toEqual(['file-IMG.png']);
    });
  });

  describe('makeAssetResolver', () => {
    it('resolves file-service://, sediment://, and bare-id pointers; null for unknown', () => {
      const assets = new Map([['file-XYZ', { url: '/data/brain-imports/file-XYZ.png', name: 'p.png', mime: 'image/png' }]]);
      const resolve = makeAssetResolver(assets);
      expect(resolve('file-service://file-XYZ').url).toBe('/data/brain-imports/file-XYZ.png');
      expect(resolve('file-XYZ').url).toBe('/data/brain-imports/file-XYZ.png');
      expect(resolve('sediment://file-XYZ').url).toBe('/data/brain-imports/file-XYZ.png');
      expect(resolve('file-service://file-MISSING')).toBe(null);
      expect(resolve(null)).toBe(null);
    });
  });

  describe('importChatgptZip', () => {
    // Drive the full pipeline against a mocked brainStorage + brain PATH so the
    // archive lands in TMP and no real DB/store is touched.
    it('imports conversations and inlines local image assets into the transcript', async () => {
      const { vi } = await import('vitest');
      vi.resetModules();
      const ARCHIVE = await mkdtemp(join(tmpdir(), 'portos-cgptzip-arch-'));
      vi.doMock('../lib/fileUtils.js', async () => {
        const actual = await vi.importActual('../lib/fileUtils.js');
        return { ...actual, PATHS: { ...actual.PATHS, brain: ARCHIVE, brainImportAssets: join(TMP, 'assets') } };
      });
      const created = [];
      vi.doMock('./brain/brainStorage.js', () => ({
        upsertWithId: vi.fn(async (_type, id, build) => { const d = build(null); created.push(d); return { id, ...d }; }),
        updateMemoryEntry: vi.fn(async (id, d) => ({ id, ...d })),
        query: vi.fn(async () => [])
      }));
      const { importChatgptZip: run } = await import('./chatgptZipImport.js');

      const conv = {
        id: 'c1', title: 'Knot help', create_time: 1700000000, current_node: 'n1',
        mapping: {
          n1: {
            id: 'n1', parent: null, children: [],
            message: {
              id: 'm1', author: { role: 'user' }, create_time: 1700000001,
              content: {
                content_type: 'multimodal_text',
                parts: ['Look at this:', { content_type: 'image_asset_pointer', asset_pointer: 'file-service://file-IMG' }]
              }
            }
          }
        }
      };
      const zipPath = await writeZip([
        ['conversations-000.json', JSON.stringify([conv])],
        ['conversation_asset_file_names.json', JSON.stringify({ 'file-IMG.dat': 'knot.png' })],
        ['file-IMG.dat', PNG],
      ]);

      const result = await run(zipPath, { tags: ['chatgpt-import'] });
      expect(result.ok).toBe(true);
      expect(result.imported).toBe(1);
      expect(result.assetStats.assetCount).toBe(1);
      expect(created[0].source).toBe('chatgpt-import');
      // The image part rendered as an inline markdown image pointing at the
      // extracted, served asset (not a `[image]` placeholder).
      expect(created[0].content).toContain('![knot.png](/data/brain-imports/file-IMG.png)');

      await rm(ARCHIVE, { recursive: true, force: true });
      vi.resetModules();
    });

    it('rejects a ZIP with no conversation shards and cleans up extracted assets', async () => {
      const { vi } = await import('vitest');
      vi.resetModules();
      const ASSET_DIR = join(TMP, 'assets-noshards');
      vi.doMock('../lib/fileUtils.js', async () => {
        const actual = await vi.importActual('../lib/fileUtils.js');
        return { ...actual, PATHS: { ...actual.PATHS, brainImportAssets: ASSET_DIR } };
      });
      const { importChatgptZip: run } = await import('./chatgptZipImport.js');

      const zipPath = await writeZip([
        ['export_manifest.json', JSON.stringify({ export_files: [] })],
        ['file-IMG.dat', PNG],
      ]);
      const result = await run(zipPath, {});
      expect(result.ok).toBe(false);
      expect(result.error).toMatch(/no conversations/i);
      // The asset was extracted before the no-shards check — it MUST be cleaned
      // up so a bad upload doesn't leave orphaned files under the served dir.
      const leftover = await readdir(ASSET_DIR).catch(() => []);
      expect(leftover).toEqual([]);
      vi.resetModules();
    });
  });

  // Through the real routes, archives and Brain store, in a temp data root.
  describe('importing a conversation again', () => {
    const IMAGE = '/data/brain-imports/file-IMG.png';
    let zipImport;
    let storage;
    let app;

    beforeEach(async () => {
      vi.resetModules();
      vi.doUnmock('./brain/brainStorage.js');
      vi.doMock('../lib/fileUtils.js', async (importOriginal) => makePathsProxy(await importOriginal(), { dataRoot: join(TMP, 'data') }));
      vi.doMock('./instanceIdentity.js', () => mockTestIdentity());
      zipImport = await import('./chatgptZipImport.js');
      storage = await import('./brain/brainStorage.js');
      app = express();
      app.use(express.json());
      app.use('/api/brain/import', (await import('../routes/brainImport.js')).default);
    });
    afterEach(() => {
      vi.doUnmock('../lib/fileUtils.js');
      vi.doUnmock('./instanceIdentity.js');
      vi.resetModules();
    });

    const conversation = (updateTime) => ({
      id: 'c1', title: 'A knot', create_time: 1700000000, update_time: updateTime, current_node: 'n1',
      mapping: {
        n1: {
          id: 'n1', parent: null,
          message: {
            id: 'm1', author: { role: 'user' },
            content: {
              parts: [
                'Look at this:',
                { content_type: 'image_asset_pointer', asset_pointer: 'file-service://file-IMG' },
                { content_type: 'image_asset_pointer', asset_pointer: 'file-service://file-NEVER' },
              ],
            },
            metadata: { attachments: [{ id: 'file-DOC', name: 'notes.pdf' }] },
          },
        },
      },
    });
    const FILES = [['file-IMG.dat', PNG], ['file-DOC.dat', PDF]];
    const importZip = async (updateTime, files = FILES) => zipImport.importChatgptZip(
      await writeZip([['conversations-000.json', JSON.stringify([conversation(updateTime)])], ...files]),
    );
    const importJson = async (updateTime) => (await request(app).post('/api/brain/import/chatgpt').send({ data: [conversation(updateTime)] })).body;
    const stored = async () => {
      const [memory] = await storage.getMemoryEntries();
      const archive = (await request(app).get(`/api/brain/import/chatgpt/archive/${memory.sourceRef}`)).body;
      return { memory, archive };
    };
    const expectFilesLinked = async () => {
      const { memory, archive } = await stored();
      for (const text of [memory.content, archive.transcript]) {
        expect(text).toContain(`](${IMAGE})`);
        expect(text).toContain('[📎 notes.pdf](/data/brain-imports/file-DOC.pdf)');
        // In no upload and not on disk.
        expect(text).toContain('[image]');
      }
    };

    it.each([
      ['ZIP that leaves the files out', () => importZip(1700000200, [])],
      ['lone conversations.json', () => importJson(1700000200)],
    ])('keeps the links to stored files when a newer %s arrives', async (_, importNewer) => {
      expect(await importZip(1700000100)).toMatchObject({ imported: 1 });

      expect(await importNewer()).toMatchObject({ imported: 0, updated: 1 });

      await expectFilesLinked();
    });

    it('adds the files of a ZIP to the same revision imported without them, once', async () => {
      expect(await importJson(1700000100)).toMatchObject({ imported: 1 });
      expect((await stored()).memory.content).not.toContain(IMAGE);

      expect(await importZip(1700000100)).toMatchObject({ updated: 1, unchanged: 0, results: [{ status: 'updated' }] });
      await expectFilesLinked();

      const before = await stored();
      expect(await importZip(1700000100)).toMatchObject({ updated: 0, unchanged: 1 });
      expect(await stored()).toEqual(before);
    });

    it('never replaces an archive with one of the same revision that has fewer files', async () => {
      await importZip(1700000100);
      const before = await stored();
      await rm(join(TMP, 'data', 'brain', 'imports', 'assets'), { recursive: true });

      expect(await importJson(1700000100)).toMatchObject({ updated: 0, unchanged: 1 });

      expect(await stored()).toEqual(before);
    });

    it('leaves text the user edited alone and adds the files to the archive only', async () => {
      await importJson(1700000100);
      const { memory } = await stored();
      await storage.updateMemoryEntry(memory.id, { title: 'My knot', content: `${memory.content}\n\nMy own note.` });

      expect(await importZip(1700000100)).toMatchObject({ updated: 1 });

      const after = await stored();
      expect(after.memory).toMatchObject({ title: 'My knot', content: `${memory.content}\n\nMy own note.` });
      expect(after.archive.transcript).toContain(IMAGE);
    });
  });
});
