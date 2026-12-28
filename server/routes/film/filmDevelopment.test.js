/**
 * Film Development library through the real Writers Room router, the real
 * multipart parser, the shared dev-artifact model and the file-backed work
 * store: import every accepted type, version and restore, per-version review
 * and notes, links, soft delete, serving headers, and the refusals (unsupported
 * types, invalid ids, cross-work requests, missing bytes, stale draft links,
 * a hand-edited path) — with the screenplay itself left untouched.
 */

import { describe, it, expect, vi, afterAll } from 'vitest';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import express from '../../lib/http/index.js';
import { errorMiddleware } from '../../lib/errorHandler.js';
import { closeLoopbackServer, request, startLoopbackServer } from '../../lib/testHelper.js';
import { makePathsProxy, lazyTempDataRoot, cleanupTempDataRoots } from '../../lib/mockPathsDataRoot.js';

const ROOT = () => lazyTempDataRoot('portos-film-development-');
vi.mock('../../lib/paths.js', async (importOriginal) => makePathsProxy(await importOriginal(), { dataRoot: ROOT }));
vi.mock('../../lib/fileUtils.js', async (importOriginal) => makePathsProxy(await importOriginal(), { dataRoot: ROOT }));
vi.mock('../../lib/ffmpeg.js', async (importOriginal) => ({
  ...(await importOriginal()),
  generateThumbnail: vi.fn(async (_video, jobId, { outDir } = {}) => {
    const dir = outDir ?? join(ROOT(), 'video-thumbnails');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${jobId}.jpg`), Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
    return `${jobId}.jpg`;
  }),
}));
vi.mock('../../services/catalog/catalogExtraction.js', () => ({ scanProseForIngredientRefs: vi.fn(async () => []) }));

const { default: writersRoomRoutes } = await import('../writersRoom.js');
const { writersRoomEvents } = await import('../../services/writersRoomEvents.js');

const app = express();
app.use(express.json());
app.use('/api/writers-room', writersRoomRoutes);
app.use(errorMiddleware);

let server;
afterAll(async () => {
  if (server) await closeLoopbackServer(server);
  cleanupTempDataRoots();
});

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
const PNG_V2 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 5, 6, 7, 8]);
const PLAN = '# Continuity\n\n<script>alert(1)</script> Ana keeps the red scarf.';
const VIEWER = '<!doctype html><script type="module">document.body.dataset.ok = "1"</script>';
const SVG = '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"><script>alert(2)</script><rect width="4" height="4"/></svg>';
const SCRIPT = 'INT. KITCHEN - DAY\n\n[[SHOT table 4s | Wide]]\nAna sits.\n\n[[SHOT door 3s]]\nThe door opens.';

const base = (workId) => `/api/writers-room/works/${workId}/development`;

async function upload(workId, { name, body, type = 'application/octet-stream', fields = {} }) {
  const form = new FormData();
  for (const [k, v] of Object.entries(fields)) form.append(k, v);
  form.append('file', new Blob([body], { type }), name);
  const encoded = new Request('http://localhost/', { method: 'POST', body: form });
  return request(app).post(base(workId))
    .set('content-type', encoded.headers.get('content-type'))
    .send(Buffer.from(await encoded.arrayBuffer()));
}

async function createFilm(title = 'Example Reel') {
  const work = (await request(app).post('/api/writers-room/works').send({ title, kind: 'screenplay' })).body;
  await request(app).put(`/api/writers-room/works/${work.id}/draft`).send({ body: SCRIPT });
  return (await request(app).get(`/api/writers-room/works/${work.id}`)).body;
}

// The in-process request helper reads bodies as text; bytes need a real socket.
async function binary(path) {
  server ||= await startLoopbackServer(app);
  const res = await fetch(`http://127.0.0.1:${server.address().port}${path}`);
  return { status: res.status, headers: Object.fromEntries(res.headers), body: Buffer.from(await res.arrayBuffer()) };
}

describe('Film Development library', () => {
  it('serves small previews for tiles with size=thumb and leaves downloads and other kinds alone', async () => {
    const { default: sharp } = await import('sharp');
    const png = await sharp({ create: { width: 1600, height: 1200, channels: 3, background: '#224466' } }).png().toBuffer();
    const work = await createFilm();
    const map = (await upload(work.id, { name: 'seating.png', body: png, type: 'image/png', fields: { kind: 'map' } })).body.artifact;
    const clip = (await upload(work.id, { name: 'comparison.mp4', body: Buffer.from('fake-mp4'), fields: { kind: 'comparison' } })).body.artifact;
    const plan = (await upload(work.id, { name: 'continuity.md', body: PLAN, fields: { kind: 'plan' } })).body.artifact;

    const thumb = await binary(`${base(work.id)}/${map.id}/file?size=thumb`);
    expect(thumb.headers['content-type']).toBe('image/webp');
    expect(thumb.body.length).toBeLessThan(png.length);
    expect((await sharp(thumb.body).metadata()).height).toBe(512);
    expect((await binary(`${base(work.id)}/${map.id}/file?size=thumb&download=1`)).body.equals(png)).toBe(true);

    const poster = await binary(`${base(work.id)}/${clip.id}/file?size=thumb`);
    expect(poster.headers['content-type']).toBe('image/jpeg');
    expect([...poster.body]).toEqual([0xff, 0xd8, 0xff, 0xd9]);

    expect((await request(app).get(`${base(work.id)}/${plan.id}/file?size=thumb`)).text).toBe(PLAN);
    expect((await request(app).get(`${base(work.id)}/nope/file?size=thumb`)).status).toBe(404);
  });

  it('keeps project ZIPs as versioned attachments even for inline and thumbnail requests', async () => {
    const work = await createFilm();
    const zip = Buffer.concat([Buffer.from([0x50, 0x4b, 5, 6]), Buffer.alloc(18)]);
    const created = await upload(work.id, { name: 'Sources.ZIP', body: zip, type: 'text/html', fields: { kind: 'other' } });
    expect(created.status).toBe(201);
    const { id } = created.body.artifact;
    const next = await upload(work.id, { name: 'index.html', body: VIEWER, fields: { artifactId: id } });
    expect(next.status).toBe(201);
    const file = `${base(work.id)}/${id}/file`;
    for (const query of ['version=1', 'version=1&size=thumb', 'version=1&download=1']) {
      const saved = await binary(`${file}?${query}`);
      expect(saved.status).toBe(200);
      expect(saved.headers['content-disposition']).toMatch(/^attachment;.*Sources-v1\.zip/);
      expect(saved.headers['content-type']).toBe('application/zip');
      expect(saved.headers['x-content-type-options']).toBe('nosniff');
      expect(saved.body).toEqual(zip);
    }
    expect((await binary(file)).headers['content-disposition']).toBeUndefined();
    const restored = await request(app).post(`${base(work.id)}/${id}/restore`).send({ version: 1 });
    expect(restored.body.artifact).toMatchObject({ version: 3, mimeType: 'application/zip' });
    expect((await binary(file)).body).toEqual(zip);
  });

  it('imports maps, plans, viewers, diagrams and clips, and serves each one isolated', async () => {
    const work = await createFilm();
    const before = (await request(app).get(`/api/writers-room/works/${work.id}`)).body;
    const events = [];
    const onEvent = (payload) => events.push(payload);
    writersRoomEvents.on('film-development', onEvent);

    const map = await upload(work.id, {
      name: 'seating.png', body: PNG, type: 'image/png',
      fields: { kind: 'map', draftId: work.activeDraftVersionId, shotIds: JSON.stringify(['table', 'door', 'table']) },
    });
    expect(map.status).toBe(201);
    expect(map.body.artifact).toMatchObject({
      kind: 'map', title: 'seating', version: 1, mimeType: 'image/png', bytes: PNG.length, status: 'pending', missing: false,
      links: { draftId: work.activeDraftVersionId, shotIds: ['table', 'door'] },
    });
    expect(map.body.artifact.file).toBe(`film-development/${work.id}/dev/${map.body.artifact.id}/v1.png`);
    const plan = await upload(work.id, { name: 'continuity.md', body: PLAN, fields: { kind: 'plan', title: 'Continuity' } });
    const viewer = await upload(work.id, { name: 'blocking.html', body: VIEWER, fields: { kind: 'viewer' } });
    const clip = await upload(work.id, { name: 'comparison.mp4', body: Buffer.from('fake-mp4'), fields: { kind: 'comparison' } });
    const diagram = await upload(work.id, { name: 'floor.svg', body: SVG, fields: { kind: 'diagram' } });
    for (const res of [plan, viewer, clip, diagram]) expect(res.status).toBe(201);
    writersRoomEvents.off('film-development', onEvent);
    expect(events).toHaveLength(5);
    expect(events[0]).toEqual({ workId: work.id, artifactId: map.body.artifact.id });

    // A reload reads the library back from disk.
    const listed = await request(app).get(base(work.id));
    expect(listed.status).toBe(200);
    expect(listed.body.devArtifacts.map((a) => a.kind).sort()).toEqual(['comparison', 'diagram', 'map', 'plan', 'viewer']);

    // The original downloads byte for byte as an attachment.
    const original = await binary(`${base(work.id)}/${map.body.artifact.id}/file?download=1`);
    expect(original.status).toBe(200);
    expect(original.body.equals(PNG)).toBe(true);
    expect(original.headers['content-disposition']).toMatch(/^attachment; filename="?seating-v1\.png"?$/);

    // Interactive HTML: scripts only inside an opaque-origin sandbox with no network scheme.
    const html = await request(app).get(`${base(work.id)}/${viewer.body.artifact.id}/file`);
    expect(html.text).toBe(VIEWER);
    const htmlCsp = html.headers['content-security-policy'];
    expect(htmlCsp).toMatch(/^sandbox allow-scripts;/);
    expect(htmlCsp).not.toMatch(/allow-same-origin|allow-top-navigation|allow-popups|allow-forms/);
    expect(htmlCsp).toMatch(/default-src 'none'/);
    expect(htmlCsp).toMatch(/connect-src data: blob:(;|$)/);
    expect(htmlCsp).not.toMatch(/https?:|\*|'self'/);
    expect(html.headers['x-content-type-options']).toBe('nosniff');

    // SVG is an image only: served as SVG under a script-free sandbox.
    const svg = await request(app).get(`${base(work.id)}/${diagram.body.artifact.id}/file`);
    expect(svg.headers['content-type']).toMatch(/^image\/svg\+xml/);
    expect(svg.headers['content-security-policy']).toMatch(/^sandbox; default-src 'none'/);
    expect(svg.headers['content-security-policy']).not.toMatch(/script/);

    // Markdown is plain text, never HTML.
    const md = await request(app).get(`${base(work.id)}/${plan.body.artifact.id}/file`);
    expect(md.headers['content-type']).toMatch(/^text\/plain/);
    expect(md.text).toBe(PLAN);

    // Managing files leaves the screenplay, its versions and its media untouched.
    const after = (await request(app).get(`/api/writers-room/works/${work.id}`)).body;
    expect(after.activeDraftBody).toBe(before.activeDraftBody);
    expect(after.drafts).toEqual(before.drafts);
    expect(after.activeDraftVersionId).toBe(before.activeDraftVersionId);
  });

  it('versions independently, keeps v1 notes and review, restores v1 and soft-deletes one file', async () => {
    const work = await createFilm();
    const { body: { artifact: map } } = await upload(work.id, { name: 'map.png', body: PNG, fields: { kind: 'map' } });
    const { body: { artifact: other } } = await upload(work.id, { name: 'wardrobe.jpg', body: PNG, fields: { kind: 'reference' } });
    const note = await request(app).post(`${base(work.id)}/${map.id}/notes`).send({ text: 'Swap the chairs' });
    expect(note.status).toBe(201);
    expect(note.body.note).toMatchObject({ text: 'Swap the chairs', version: 1, resolvedAt: null });
    await request(app).post(`${base(work.id)}/${map.id}/review`).send({ status: 'approved' });

    const v2 = await upload(work.id, { name: 'map-revised.png', body: PNG_V2, fields: { artifactId: map.id } });
    expect(v2.status).toBe(201);
    expect(v2.body.artifact).toMatchObject({ id: map.id, version: 2, status: 'pending' });
    // A version without a title keeps the stored title, not the upload's file name.
    expect(v2.body.artifact.title).toBe(map.title);
    // v1 keeps its own approval and its note.
    expect(v2.body.artifact.versions.map((v) => [v.version, v.status])).toEqual([[1, 'approved'], [2, 'pending']]);
    expect(v2.body.artifact.notes.map((n) => [n.text, n.version])).toEqual([['Swap the chairs', 1]]);

    // Reviewing v2 does not touch v1; a note can address v1 explicitly.
    const changes = await request(app).post(`${base(work.id)}/${map.id}/review`).send({ status: 'changes-requested', note: 'Too dark' });
    expect(changes.body.artifact.status).toBe('changes-requested');
    expect(changes.body.artifact.versions.map((v) => v.status)).toEqual(['approved', 'changes-requested']);
    const v1Note = await request(app).post(`${base(work.id)}/${map.id}/notes`).send({ text: 'Keep this framing', version: 1 });
    expect(v1Note.body.note.version).toBe(1);
    expect((await request(app).post(`${base(work.id)}/${map.id}/notes`).send({ text: 'x', version: 9 })).status).toBe(404);
    const resolved = await request(app).patch(`${base(work.id)}/${map.id}/notes/${note.body.note.id}`).send({ resolved: true });
    expect(resolved.body.note.resolvedAt).toEqual(expect.any(String));

    // Both versions stay readable; restoring v1 makes its bytes current as v3.
    const first = await binary(`${base(work.id)}/${map.id}/file?version=1`);
    expect(first.body.equals(PNG)).toBe(true);
    const restored = await request(app).post(`${base(work.id)}/${map.id}/restore`).send({ version: 1 });
    expect(restored.status).toBe(201);
    expect(restored.body.artifact).toMatchObject({ version: 3, status: 'pending' });
    expect(restored.body.artifact.versions.at(-1).source).toBe('restore:v1');
    expect((await binary(`${base(work.id)}/${map.id}/file`)).body.equals(PNG)).toBe(true);
    expect((await binary(`${base(work.id)}/${map.id}/file?version=2`)).body.equals(PNG_V2)).toBe(true);

    // Soft delete hides one file and leaves the other.
    const removed = await request(app).delete(`${base(work.id)}/${map.id}`);
    expect(removed.status).toBe(200);
    expect(removed.body.library.devArtifacts.map((a) => a.id)).toEqual([other.id]);
    expect((await request(app).get(`${base(work.id)}/${map.id}/file`)).status).toBe(404);
    expect((await request(app).get(`${base(work.id)}/${other.id}/file`)).status).toBe(200);
    const detail = base(work.id) + '?view=detail&artifactId=' + map.id;
    expect((await request(app).get(detail)).body.artifact).toBeNull();
    const trash = (await request(app).get(base(work.id) + '?view=page&removed=1')).body;
    expect(trash.items).toMatchObject([{ id: map.id, versionCount: 3, totalBytes: PNG.length * 3 }]);
    const returned = await request(app).patch(base(work.id) + '/' + map.id + '?view=summary').send({ deleted: false });
    expect(returned.body.library.devArtifacts).toBeUndefined();
    expect(returned.body.artifact.id).toBe(map.id);
    expect(returned.body.library.stats).toMatchObject({ total: 2, removed: 0 });
    expect((await request(app).get(detail)).body.artifact.versions).toEqual(restored.body.artifact.versions);
    expect((await request(app).patch(base(work.id) + '/' + map.id).send({ deleted: true })).status).toBe(400);
  });

  it('accepts a 101st file and long version histories, searches and pages the entire library', async () => {
    const work = await createFilm();
    const url = base(work.id);
    const { body: { artifact } } = await upload(work.id, { name: 'map.png', body: PNG, fields: { kind: 'map' } });
    // Simulate an existing library at the old limit without uploading a hundred fixtures.
    const libraryFile = join(ROOT(), 'film-development', work.id, 'library.json');
    const doc = JSON.parse(readFileSync(libraryFile, 'utf8'));
    const oldest = doc.devArtifacts[0];
    oldest.updatedAt = '2020-03-04T10:00:00.000Z';
    oldest.notes = [{ version: 1, target: 'Study clip', text: 'old-study.mp4' }];
    oldest.links = { draftId: work.activeDraftVersionId, shotIds: ['pier'] };
    for (let i = 1; i < 100; i++) doc.devArtifacts.push({
      ...artifact, id: 'fdv-' + String(i).padStart(36, '0'), title: 'Diagram ' + i,
    });
    writeFileSync(libraryFile, JSON.stringify(doc));
    const extra = await upload(work.id, { name: 'cut.md', body: PLAN, fields: { kind: 'plan' } });
    expect(extra.status).toBe(201);
    const summary = (await request(app).get(url + '?view=summary')).body;
    expect(summary.stats).toMatchObject({ total: 101, versions: 101, bytes: PNG.length * 100 + Buffer.byteLength(PLAN) });
    expect(summary.devArtifacts).toBeUndefined();
    expect(summary.shotCounts.pier).toBe(1);
    expect(summary.studies.map(a => a.id)).toEqual([artifact.id]);
    const seen = [];
    let cursor;
    do {
      const page = (await request(app).get(url + '?view=page' + (cursor ? '&cursor=' + cursor : ''))).body;
      expect(page.total).toBe(101);
      expect(page.items.length).toBeLessThanOrEqual(32);
      expect(page.items[0].versions).toBeUndefined();
      seen.push(...page.items.map(a => a.id));
      cursor = page.nextCursor;
    } while (cursor && seen.length <= 101);
    expect(seen).toHaveLength(101);
    expect(new Set(seen).size).toBe(101);
    expect(seen.at(-1)).toBe(artifact.id);
    const match = await request(app).get(url + '?view=page&q=OLD-STUDY&kind=map&status=pending&shotId=pier');
    expect(match.body.items).toMatchObject([{ id: artifact.id, missing: false }]);
    expect((await request(app).get(url + '?view=page&cursor=bad')).status).toBe(400);

    const next = JSON.parse(readFileSync(libraryFile, 'utf8'));
    next.devArtifacts[0].versions = Array.from({ length: 1000 }, (_, i) => ({ ...artifact.versions[0], version: i + 1 }));
    next.devArtifacts[0].version = 1000;
    writeFileSync(libraryFile, JSON.stringify(next));
    const added = await upload(work.id, { name: 'map.png', body: PNG_V2, fields: { artifactId: artifact.id } });
    expect(added.status).toBe(201);
    expect(added.body.artifact.version).toBe(1001);
    expect((await binary(url + '/' + artifact.id + '/file?version=1001')).body.equals(PNG_V2)).toBe(true);
    expect((await request(app).get(url + '?view=page&sort=largest')).body.items[0]).toMatchObject({ id: artifact.id, versionCount: 1001 });
  });

  it('links drafts and shots, keeps stale shot links, and refuses a draft from another work', async () => {
    const work = await createFilm();
    const second = await createFilm('Other Reel');
    const { body: { artifact } } = await upload(work.id, {
      name: 'map.png', body: PNG, fields: { kind: 'map', shotIds: JSON.stringify(['table', 'door']) },
    });
    const foreignDraft = await request(app).patch(`${base(work.id)}/${artifact.id}`).send({ draftId: second.activeDraftVersionId });
    expect(foreignDraft.status).toBe(422);
    const importForeign = await upload(work.id, { name: 'x.png', body: PNG, fields: { kind: 'map', draftId: second.activeDraftVersionId } });
    expect(importForeign.status).toBe(422);
    const badShot = await request(app).patch(`${base(work.id)}/${artifact.id}`).send({ shotIds: ['../etc'] });
    expect(badShot.status).toBe(400);

    // The script loses the "door" shot; the link is kept for the editor to flag.
    await request(app).put(`/api/writers-room/works/${work.id}/draft`).send({ body: 'INT. KITCHEN - DAY\n\n[[SHOT table 4s]]\nAna sits.' });
    const listed = await request(app).get(base(work.id));
    expect(listed.body.devArtifacts[0].links.shotIds).toEqual(['table', 'door']);

    const relinked = await request(app).patch(`${base(work.id)}/${artifact.id}`).send({ title: 'Seating', draftId: work.activeDraftVersionId, shotIds: ['table'] });
    expect(relinked.status).toBe(200);
    expect(relinked.body.artifact).toMatchObject({ title: 'Seating', links: { draftId: work.activeDraftVersionId, shotIds: ['table'] } });
    const cleared = await request(app).patch(`${base(work.id)}/${artifact.id}`).send({ draftId: null, shotIds: [] });
    expect(cleared.body.artifact.links).toEqual({ draftId: null, shotIds: [] });
  });

  it('refuses unsupported types, invalid ids, cross-work requests, missing bytes and hand-edited paths', async () => {
    const work = await createFilm();
    const second = await createFilm('Other Reel');
    const gif = await upload(work.id, { name: 'anim.gif', body: PNG, fields: { kind: 'map' } });
    expect(gif.status).toBe(400);
    expect(gif.body.error).toMatch(/Unsupported file type/);
    expect((await upload(work.id, { name: 'file.constructor', body: PNG, fields: { kind: 'other' } })).status).toBe(400);
    const noKind = await upload(work.id, { name: 'map.png', body: PNG });
    expect(noKind.status).toBe(400);
    const badId = await upload(work.id, { name: 'map.png', body: PNG, fields: { artifactId: '../../etc' } });
    expect(badId.status).toBe(400);
    expect((await request(app).get('/api/writers-room/works/not-a-work/development')).status).toBe(400);
    expect((await request(app).get('/api/writers-room/works/wr-work-00000000-0000-0000-0000-000000000000/development')).status).toBe(404);
    for (const query of ['extra=1', 'view=detail', 'view=detail&artifactId=a&q=x', 'view=page&artifactId=a', 'view=summary&q=x', 'artifactId=a', 'sort=recent']) {
      expect((await request(app).get(`${base(work.id)}?${query}`)).status, query).toBe(400);
    }

    const { body: { artifact } } = await upload(work.id, { name: 'map.png', body: PNG, fields: { kind: 'map' } });
    // Another work cannot resolve, review, note or delete this file by its id.
    expect((await request(app).get(`${base(second.id)}/${artifact.id}/file`)).status).toBe(404);
    expect((await request(app).post(`${base(second.id)}/${artifact.id}/review`).send({ status: 'approved' })).status).toBe(404);
    expect((await request(app).post(`${base(second.id)}/${artifact.id}/notes`).send({ text: 'x' })).status).toBe(404);
    expect((await request(app).delete(`${base(second.id)}/${artifact.id}`)).status).toBe(404);
    expect((await upload(second.id, { name: 'map.png', body: PNG, fields: { artifactId: artifact.id } })).status).toBe(404);
    expect((await request(app).get(base(second.id))).body.devArtifacts).toEqual([]);

    // Missing bytes are reported, not served blank.
    rmSync(join(ROOT(), artifact.file));
    const listed = await request(app).get(base(work.id));
    expect(listed.body.devArtifacts[0]).toMatchObject({ id: artifact.id, missing: true });
    const missing = await request(app).get(`${base(work.id)}/${artifact.id}/file`);
    expect(missing.status).toBe(404);
    expect(missing.body.code).toBe('DEV_ARTIFACT_FILE_MISSING');
    expect((await request(app).post(`${base(work.id)}/${artifact.id}/restore`).send({ version: 1 })).status).toBe(404);

    // A library edited to point at another work's file (or outside the root) cannot serve it.
    const { body: { artifact: foreign } } = await upload(second.id, { name: 'secret.png', body: PNG, fields: { kind: 'map' } });
    const libraryFile = join(ROOT(), 'film-development', work.id, 'library.json');
    const doc = JSON.parse(readFileSync(libraryFile, 'utf8'));
    doc.devArtifacts[0].versions[0].file = foreign.file;
    writeFileSync(libraryFile, JSON.stringify(doc));
    expect((await request(app).get(`${base(work.id)}/${artifact.id}/file`)).status).toBe(404);
    doc.devArtifacts[0].versions[0].file = '../../etc/passwd';
    writeFileSync(libraryFile, JSON.stringify(doc));
    expect((await request(app).get(`${base(work.id)}/${artifact.id}/file`)).status).toBe(404);

    // A corrupt library is an error, never an empty list.
    writeFileSync(libraryFile, '{not json');
    expect((await request(app).get(base(work.id))).status).toBe(500);
  });
});
