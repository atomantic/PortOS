/**
 * Music Video development artifacts ("ingredients"), through the real router,
 * the real multipart parser, devArtifactService.js / devArtifacts.js and the
 * real file-backed project store: import (new artifact and new version), list,
 * serve under a sandboxing CSP, notes, review, soft delete, and the guards on
 * file type and stored paths.
 */

import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import express from '../lib/http/index.js';
import { existsSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { closeLoopbackServer, request, startLoopbackServer } from '../lib/testHelper.js';
import { errorMiddleware } from '../lib/errorHandler.js';
import { makePathsProxy, lazyTempDataRoot, cleanupTempDataRoots } from '../lib/mockPathsDataRoot.js';

const ROOT = () => lazyTempDataRoot('mv-dev-artifact-route-test-');
vi.mock('../lib/paths.js', async (importOriginal) => makePathsProxy(await importOriginal(), { dataRoot: ROOT }));
const POSTER = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
const posters = vi.hoisted(() => ({ made: 0 }));
// ffmpeg itself is covered elsewhere; here it writes a stand-in poster where the real one would.
vi.mock('../lib/ffmpeg.js', async (importOriginal) => ({
  ...(await importOriginal()),
  generateThumbnail: vi.fn(async (_video, jobId, { outDir } = {}) => {
    const { mkdirSync, writeFileSync } = await import('node:fs');
    const dir = outDir ?? join(ROOT(), 'video-thumbnails');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${jobId}.jpg`), POSTER);
    posters.made += 1;
    return `${jobId}.jpg`;
  }),
}));
vi.mock('../services/settings.js', () => ({ getSettings: vi.fn(async () => ({})) }));
// The PDF export's browser: records the page it was handed and the print call,
// and streams back a stand-in PDF in two chunks (the real print is covered by
// devArtifactPdf.browser.test.js).
const printed = [];
const isolation = vi.hoisted(() => ({ support: { platform: 'darwin', seatbeltAvailable: true, bubblewrapAvailable: false, hostResolverSockets: [] } }));
vi.mock('../services/htmlComposition/ownedBrowser.js', () => ({ readPreviewIsolationSupport: async () => isolation.support }));
vi.mock('../services/htmlComposition/browser.js', async () => {
  const { readFile } = await import('node:fs/promises');
  return {
    openComposition: vi.fn(async (directory, options) => {
      const job = { html: await readFile(join(ROOT(), directory, 'index.html'), 'utf8'), options, calls: [], closed: false };
      printed.push(job);
      const chunks = ['%PDF-1.7\n', '%%EOF\n'];
      return {
        evaluate: vi.fn(async () => true),
        send: vi.fn(async (method, params) => {
          job.calls.push([method, params]);
          if (method === 'Page.printToPDF') return { stream: 'pdf-stream' };
          if (method === 'IO.read') { const data = chunks.shift(); return { data: Buffer.from(data).toString('base64'), base64Encoded: true, eof: !chunks.length }; }
          return {};
        }),
        check: () => {},
        close: vi.fn(async () => { job.closed = true; }),
      };
    }),
  };
});

const { default: musicVideoRoutes } = await import('./musicVideo/index.js');
const projects = await import('../services/musicVideo/projects/projects.js');

const app = express();
app.use(express.json());
app.use('/api/music-video', musicVideoRoutes);
app.use(errorMiddleware);

const SHEET_V1 = '<!doctype html><title>Sheet</title><h1>Cast v1</h1><script>document.title = "x"</script>';
const SHEET_V2 = '<!doctype html><title>Sheet</title><h1>Cast v2</h1>';

async function upload(projectId, { name = 'sheet.html', body = SHEET_V1, type = 'text/html', fields = {} } = {}) {
  const form = new FormData();
  for (const [k, v] of Object.entries(fields)) form.append(k, v);
  form.append('file', new Blob([body], { type }), name);
  const encoded = new Request('http://localhost/', { method: 'POST', body: form });
  return request(app).post(`/api/music-video/${projectId}/dev-artifacts`)
    .set('content-type', encoded.headers.get('content-type'))
    .send(Buffer.from(await encoded.arrayBuffer()));
}

// The in-process request helper reads bodies as text; bytes need a real socket.
async function fetchBytes(path) {
  server ||= await startLoopbackServer(app);
  const res = await fetch(`http://127.0.0.1:${server.address().port}${path}`);
  return { status: res.status, type: res.headers.get('content-type'), bytes: Buffer.from(await res.arrayBuffer()) };
}
let server;

const devDir = (projectId) => join(ROOT(), 'music-video', projectId, 'dev');

let project;
beforeEach(async () => {
  rmSync(join(ROOT(), 'music-video-projects.json'), { force: true });
  rmSync(join(ROOT(), 'music-video'), { recursive: true, force: true });
  printed.length = 0;
  project = await projects.createProject({ name: 'Example Video' });
});
afterAll(async () => {
  if (server) await closeLoopbackServer(server);
  cleanupTempDataRoots();
});

describe('music-video development artifacts', () => {
  it('imports a sheet with its review state, versions it, and serves each version sandboxed', async () => {
    const created = await upload(project.id, {
      fields: { kind: 'cast-sets', title: 'Cast & Sets — Example', status: 'approved', notes: JSON.stringify(['Shorter braid', { text: 'Wider framing on the quay', target: 'test:1' }]) },
    });
    expect(created.status).toBe(201);
    const { artifact } = created.body;
    expect(artifact).toMatchObject({ kind: 'cast-sets', title: 'Cast & Sets — Example', status: 'approved', version: 1, mimeType: 'text/html' });
    expect(artifact.notes.map((n) => [n.text, n.target])).toEqual([['Shorter braid', null], ['Wider framing on the quay', 'test:1']]);
    expect(artifact.file).toBe(`music-video/${project.id}/dev/${artifact.id}/v1.html`);

    // Persisted on the record (not just echoed).
    expect((await projects.getProject(project.id)).devArtifacts.map((a) => a.id)).toEqual([artifact.id]);

    // A new version of the same artifact resets the review to pending.
    const v2 = await upload(project.id, { body: SHEET_V2, fields: { artifactId: artifact.id } });
    expect(v2.status).toBe(201);
    expect(v2.body.artifact).toMatchObject({ id: artifact.id, version: 2, status: 'pending' });
    expect(v2.body.artifact.versions.map((v) => v.version)).toEqual([1, 2]);

    const current = await request(app).get(`/api/music-video/${project.id}/dev-artifacts/${artifact.id}/file`);
    expect(current.status).toBe(200);
    expect(current.text).toBe(SHEET_V2);
    const csp = current.headers['content-security-policy'];
    // Its own inline script may run, but only in an opaque origin with no network.
    expect(csp).toMatch(/^sandbox allow-scripts;/);
    expect(csp).not.toMatch(/allow-same-origin/);
    expect(csp).toMatch(/default-src 'none'/);
    expect(current.headers['x-content-type-options']).toBe('nosniff');

    const first = await request(app).get(`/api/music-video/${project.id}/dev-artifacts/${artifact.id}/file?version=1`);
    expect(first.text).toBe(SHEET_V1);
    expect((await request(app).get(`/api/music-video/${project.id}/dev-artifacts/${artifact.id}/file?version=3`)).status).toBe(404);
  });

  it('adds and resolves notes, approves or requests changes, and soft-deletes', async () => {
    const { body: { artifact } } = await upload(project.id, { fields: { kind: 'storyboard', title: 'Board' } });
    const noted = await request(app).post(`/api/music-video/${project.id}/dev-artifacts/${artifact.id}/notes`).send({ text: 'Open on the harbor', target: 'set:harbor' });
    expect(noted.status).toBe(201);
    expect(noted.body.note).toMatchObject({ text: 'Open on the harbor', target: 'set:harbor', version: 1, resolvedAt: null });

    const resolved = await request(app).patch(`/api/music-video/${project.id}/dev-artifacts/${artifact.id}/notes/${noted.body.note.id}`).send({ resolved: true });
    expect(resolved.body.note.resolvedAt).toBeTruthy();

    const changes = await request(app).post(`/api/music-video/${project.id}/dev-artifacts/${artifact.id}/review`).send({ status: 'changes-requested', note: 'Warmer light' });
    expect(changes.body.artifact.status).toBe('changes-requested');
    expect(changes.body.artifact.notes.at(-1).text).toBe('Warmer light');
    const approved = await request(app).post(`/api/music-video/${project.id}/dev-artifacts/${artifact.id}/review`).send({ status: 'approved' });
    expect(approved.body.artifact.status).toBe('approved');
    expect((await projects.getProject(project.id)).devArtifacts[0].status).toBe('approved');

    const removed = await request(app).delete(`/api/music-video/${project.id}/dev-artifacts/${artifact.id}`);
    expect(removed.status).toBe(200);
    expect((await projects.getProject(project.id)).devArtifacts.find((a) => a.id === artifact.id)).toMatchObject({ deleted: true });
    expect((await request(app).get(`/api/music-video/${project.id}/dev-artifacts/${artifact.id}/file`)).status).toBe(404);
    // Soft delete: the bytes stay (a clone may still point at them).
    expect(existsSync(join(devDir(project.id), artifact.id, 'v1.html'))).toBe(true);
  });

  it('serves Markdown as plain text and media under a script-free sandbox', async () => {
    const { body: { artifact } } = await upload(project.id, { name: 'treatment.md', body: '# Treatment\n<b>x</b>', type: 'text/markdown', fields: { kind: 'treatment', title: 'Treatment' } });
    expect(artifact.mimeType).toBe('text/markdown');
    const served = await request(app).get(`/api/music-video/${project.id}/dev-artifacts/${artifact.id}/file`);
    expect(served.headers['content-type']).toMatch(/^text\/plain/);
    expect(served.headers['content-security-policy']).toMatch(/^sandbox;/);
  });

  it('keeps planning images out of a code-only project but accepts rendered frames as storyboard evidence', async () => {
    const codeOnly = await projects.createProject({ name: 'Code Only', mediaMode: 'code-only' });
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
    const guide = await upload(codeOnly.id, { name: 'sheet.png', body: png, type: 'image/png', fields: { kind: 'cast-sets', title: 'Painted sheet' } });
    expect(guide.status).toBe(422);
    expect(guide.body.code).toBe('MUSIC_VIDEO_MEDIA_POLICY');
    const frames = await upload(codeOnly.id, { name: 'frames.png', body: png, type: 'image/png', fields: { kind: 'storyboard', title: 'Rendered frames' } });
    expect(frames.status).toBe(201);
    expect(frames.body.artifact.mimeType).toBe('image/png');
    // the HTML guide path is unchanged
    const html = await upload(codeOnly.id, { fields: { kind: 'cast-sets', title: 'Code-authored sheet' } });
    expect(html.status).toBe(201);
    // .htm planning sheet is accepted as HTML under the media policy
    const htm = await upload(codeOnly.id, { name: 'sheet.htm', fields: { kind: 'cast-sets', title: 'Code-authored sheet htm' } });
    expect(htm.status).toBe(201);
    expect(htm.body.artifact.mimeType).toBe('text/html');
    expect(htm.body.artifact.file).toMatch(/\.html$/);
  });

  it('judges a new version of a stored artifact by its stored kind, not the request kind', async () => {
    const codeOnly = await projects.createProject({ name: 'Code Only Versions', mediaMode: 'code-only' });
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
    const board = await upload(codeOnly.id, { name: 'frames.png', body: png, type: 'image/png', fields: { kind: 'storyboard', title: 'Board' } });
    expect(board.status).toBe(201);
    // No kind on the request: the stored storyboard is still review evidence.
    const boardV2 = await upload(codeOnly.id, { name: 'frames-2.png', body: png, type: 'image/png', fields: { artifactId: board.body.artifact.id } });
    expect(boardV2.status).toBe(201);
    expect(boardV2.body.artifact).toMatchObject({ kind: 'storyboard', version: 2, title: 'Board' });

    const clip = await upload(codeOnly.id, { name: 'clip.mp4', body: 'mp4-bytes', type: 'video/mp4', fields: { kind: 'animatic', title: 'Animatic' } });
    expect(clip.status).toBe(201);
    const clipV2 = await upload(codeOnly.id, { name: 'clip-2.mp4', body: 'mp4-bytes-2', type: 'video/mp4', fields: { artifactId: clip.body.artifact.id } });
    expect(clipV2.status).toBe(201);
    expect(clipV2.body.artifact).toMatchObject({ kind: 'animatic', version: 2 });

    // A stored treatment stays planning: an image version is refused whatever kind the request names.
    const treatment = await upload(codeOnly.id, { name: 'treatment.html', fields: { kind: 'treatment', title: 'Treatment' } });
    expect(treatment.status).toBe(201);
    const refused = await upload(codeOnly.id, { name: 'painted.png', body: png, type: 'image/png', fields: { artifactId: treatment.body.artifact.id } });
    expect(refused.status).toBe(422);
    expect(refused.body.code).toBe('MUSIC_VIDEO_MEDIA_POLICY');
    const refusedWithKind = await upload(codeOnly.id, { name: 'painted-2.png', body: png, type: 'image/png', fields: { kind: 'storyboard', artifactId: treatment.body.artifact.id } });
    expect(refusedWithKind.status).toBe(422);
    expect(refusedWithKind.body.code).toBe('MUSIC_VIDEO_MEDIA_POLICY');
    expect((await projects.getProject(codeOnly.id)).devArtifacts.find((a) => a.id === treatment.body.artifact.id).version).toBe(1);
  });

  it('keeps the stored title on a new version without a title, and takes a new one when given', async () => {
    const { body: { artifact } } = await upload(project.id, { name: 'first-cut.html', fields: { kind: 'cast-sets', title: 'Cast sheet' } });
    const noTitle = await upload(project.id, { name: 'second-cut.html', body: SHEET_V2, fields: { artifactId: artifact.id } });
    expect(noTitle.status).toBe(201);
    expect(noTitle.body.artifact).toMatchObject({ id: artifact.id, title: 'Cast sheet', version: 2 });
    const titled = await upload(project.id, { name: 'third-cut.html', body: SHEET_V1, fields: { artifactId: artifact.id, title: 'Cast sheet, revised' } });
    expect(titled.status).toBe(201);
    expect(titled.body.artifact).toMatchObject({ title: 'Cast sheet, revised', version: 3 });
    expect((await projects.getProject(project.id)).devArtifacts[0].title).toBe('Cast sheet, revised');
  });

  it('imports .htm as an HTML sheet, normalising file extension and serving under HTML CSP', async () => {
    const res = await upload(project.id, {
      name: 'sheet.htm',
      body: '<!doctype html><title>Htm Sheet</title><h1>HTM</h1>',
      type: 'text/html',
      fields: { kind: 'cast-sets', title: 'Planning Sheet' },
    });
    expect(res.status).toBe(201);
    expect(res.body.artifact.mimeType).toBe('text/html');
    expect(res.body.artifact.file).toMatch(/\.html$/);
    expect(existsSync(join(ROOT(), res.body.artifact.file))).toBe(true);

    const served = await request(app).get(`/api/music-video/${project.id}/dev-artifacts/${res.body.artifact.id}/file`);
    expect(served.status).toBe(200);
    expect(served.headers['content-type']).toMatch(/^text\/html/);
    expect(served.headers['content-security-policy']).toMatch(/^sandbox allow-scripts;/);
  });

  it('refuses an unsupported file type and a new artifact without a kind, storing nothing', async () => {
    const exe = await upload(project.id, { name: 'tool.exe', body: 'MZ', type: 'application/octet-stream', fields: { kind: 'other', title: 'x' } });
    expect(exe.status).toBe(400);
    const noKind = await upload(project.id, { fields: { title: 'x' } });
    expect(noKind.status).toBe(400);
    expect(existsSync(devDir(project.id)) ? readdirSync(devDir(project.id)) : []).toEqual([]);
    expect((await projects.getProject(project.id)).devArtifacts).toBeUndefined();
  });

  it('will not serve a stored path that escapes the music-video folder', async () => {
    const { body: { artifact } } = await upload(project.id, { fields: { kind: 'other', title: 'x' } });
    await projects.mutateProjectRecord(project.id, (current) => ({
      project: {
        ...current,
        devArtifacts: current.devArtifacts.map((a) => ({ ...a, file: '../music-video-projects.json', versions: a.versions.map((v) => ({ ...v, file: '../music-video-projects.json' })) })),
      },
    }));
    const res = await request(app).get(`/api/music-video/${project.id}/dev-artifacts/${artifact.id}/file`);
    expect(res.status).toBe(404);
  });

  it('serves a small preview for tiles when asked with size=thumb', async () => {
    const { default: sharp } = await import('sharp');
    const png = await sharp({ create: { width: 1600, height: 1200, channels: 3, background: '#224466' } }).png().toBuffer();
    const image = (await upload(project.id, { name: 'plate.png', body: png, type: 'image/png', fields: { kind: 'other' } })).body.artifact;
    const url = (id, query = '') => `/api/music-video/${project.id}/dev-artifacts/${id}/file${query}`;
    const original = await fetchBytes(url(image.id));
    const thumb = await fetchBytes(url(image.id, '?size=thumb'));
    expect(thumb.type).toBe('image/webp');
    expect(thumb.bytes.length).toBeLessThan(original.bytes.length);
    expect((await sharp(thumb.bytes).metadata()).height).toBe(512);

    posters.made = 0;
    const clip = (await upload(project.id, { name: 'cut.mp4', body: 'not-a-real-mp4', type: 'video/mp4', fields: { kind: 'animatic' } })).body.artifact;
    const poster = await fetchBytes(url(clip.id, '?size=thumb'));
    expect(poster.type).toBe('image/jpeg');
    expect(poster.bytes.equals(POSTER)).toBe(true);
    await fetchBytes(url(clip.id, '?size=thumb'));
    expect(posters.made).toBe(1);
    // Previews live in their own regenerable folder, never beside generated-video posters.
    expect(existsSync(join(ROOT(), 'video-thumbnails'))).toBe(false);
    expect(readdirSync(join(ROOT(), 'dev-artifact-previews')).sort()).toEqual([`${clip.id}.v1.jpg`, `${image.id}.v1.webp`].sort());

    // Other kinds fall back to the file itself; an unknown artifact still 404s; only 'thumb' is a size.
    const sheet = (await upload(project.id, { fields: { kind: 'cast-sets' } })).body.artifact;
    expect((await request(app).get(url(sheet.id, '?size=thumb'))).text).toBe(SHEET_V1);
    expect((await request(app).get(url('missing', '?size=thumb'))).status).toBe(404);
    expect((await request(app).get(url(image.id, '?size=huge'))).status).toBe(400);
  });

  it('exports an HTML sheet version as a PDF from the jailed browser and refuses other files', async () => {
    const title = 'Cast & Sets — Example Video';
    const { body: { artifact } } = await upload(project.id, { fields: { kind: 'cast-sets', title } });
    await upload(project.id, { body: SHEET_V2, fields: { artifactId: artifact.id, title } });

    const res = await request(app).get(`/api/music-video/${project.id}/dev-artifacts/${artifact.id}/pdf?version=1`);
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toBe('application/pdf');
    expect(res.headers['content-disposition']).toBe('attachment; filename="Cast-and-Sets-Example-Video-v1.pdf"');
    expect(res.text).toBe('%PDF-1.7\n%%EOF\n');
    // The version asked for, in the sandboxed owned browser, printed with its own colors; scratch removed.
    expect(printed).toHaveLength(1);
    expect(printed[0].html).toBe(SHEET_V1);
    expect(printed[0].options).toMatchObject({ ownedBrowser: true, isolation: 'required', lockLoopback: true });
    expect(printed[0].calls.find(([m]) => m === 'Page.printToPDF')[1]).toMatchObject({ printBackground: true, transferMode: 'ReturnAsStream' });
    expect(printed[0].calls.at(-1)).toEqual(['IO.close', { handle: 'pdf-stream' }]);
    expect(printed[0].closed).toBe(true);
    expect(readdirSync(join(ROOT(), 'music-video-pdf'))).toEqual([]);

    // Current version when none is named.
    expect((await request(app).get(`/api/music-video/${project.id}/dev-artifacts/${artifact.id}/pdf`)).status).toBe(200);
    expect(printed[1].html).toBe(SHEET_V2);

    const { body: { artifact: notes } } = await upload(project.id, { name: 'notes.md', body: '# Notes', type: 'text/markdown', fields: { kind: 'other', title: 'Notes' } });
    const refused = await request(app).get(`/api/music-video/${project.id}/dev-artifacts/${notes.id}/pdf`);
    expect(refused.status).toBe(400);
    expect(refused.body.code).toBe('DEV_ARTIFACT_PDF_UNSUPPORTED');
    expect((await request(app).get(`/api/music-video/${project.id}/dev-artifacts/${artifact.id}/pdf?version=1&version=2`)).status).toBe(400);
    expect(printed).toHaveLength(2);
  });

  it('reports whether this host can print, naming the missing jail when it cannot', async () => {
    expect((await request(app).get('/api/music-video/pdf-export/availability')).body).toEqual({ available: true, reason: null });
    isolation.support = { platform: 'win32', seatbeltAvailable: false, bubblewrapAvailable: false, hostResolverSockets: [] };
    const res = await request(app).get('/api/music-video/pdf-export/availability');
    expect(res.body.available).toBe(false);
    expect(res.body.reason).toMatch(/^PDF export runs in the sandboxed preview browser\. .*win32/);
  });
});
