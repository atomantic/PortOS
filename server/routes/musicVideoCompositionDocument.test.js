/**
 * Music Video composition documents, through the real router, the real
 * multipart parser, compositionDocument.js and the real file-backed project
 * store: zip / data-folder / template import, manifest, export, preview, the
 * file bridge, and the refusals (traversal, symlinks, reserved names).
 */

import { readLayeredEngine } from '../services/musicVideo/layeredEngineSource.js';
import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest';
import express from '../lib/http/index.js';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { existsSync, readdirSync, rmSync } from 'node:fs';
import { mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { request } from '../lib/testHelper.js';
import { filmLookPreset } from '../lib/film/filmLook.js';
import { errorMiddleware } from '../lib/errorHandler.js';
import { createZip } from '../lib/zipWriter.js';
import { readZipArchive } from '../lib/zipArchive.js';
import { makePathsProxy, lazyTempDataRoot, cleanupTempDataRoots } from '../lib/mockPathsDataRoot.js';

const ROOT = () => lazyTempDataRoot('mv-composition-document-route-test-');
vi.mock('../lib/paths.js', async (importOriginal) => makePathsProxy(await importOriginal(), { dataRoot: ROOT }));
vi.mock('../services/settings.js', () => ({ settingsEvents: new EventEmitter(), getSettings: vi.fn(async () => ({})) }));
// Imports schedule a real overlay check. Own its full promise before replacing
// project fixtures; the pixel/browser contract lives in overlayTextService.browser.test.js.
const overlayChecks = vi.hoisted(() => ({ pending: [], probe: vi.fn() }));
vi.mock('../services/musicVideo/composition/documentRender.js', async (original) => ({ ...await original(), probeDocumentText: overlayChecks.probe }));
vi.mock('../services/musicVideo/overlayTextService.js', async (original) => {
  const service = await original();
  return { ...service, checkOverlayTextInBackground(projectId) {
    const done = service.checkOverlayTextInBackground(projectId);
    overlayChecks.pending.push(done);
    return done;
  } };
});
const settleOverlayChecks = async () => {
  await Promise.all(overlayChecks.pending.splice(0));
};

const auth = vi.hoisted(() => ({ enabled: false }));
vi.mock('../services/auth.js', async (original) => ({
  ...await original(), isAuthEnabled: vi.fn(async () => auth.enabled),
}));
const { authGate, hostControlRouteGate } = await import('../services/authGate.js');
const { createSession } = await import('../services/auth.js');

const { default: musicVideoRoutes } = await import('./musicVideo/index.js');
const projects = await import('../services/musicVideo/projects/projects.js');
const filmActions = await import('../services/musicVideo/projects/projectFilmActions.js');
const { unsupportedDocumentEffects, UPGRADABLE_IMAGE_EFFECT_MODULES, COMPATIBLE_IMAGE_EFFECT_MODULES } = await import('../services/musicVideo/composition/compositionDocumentRead.js');
const { buildDocumentPreview } = await import('../services/musicVideo/composition/documentPreview.js');
const { captureMusicVideoEvidence, musicVideoDependencyChanges } = await import('../lib/musicVideo/musicVideoDependencies.js');

// The document preview page has no HTTP route; the service is the contract.
const previewOf = async (id) => {
  try { return { status: 200, body: await buildDocumentPreview(await projects.getProject(id)) }; }
  catch (error) { return { status: error.status ?? 500, body: { code: error.code, error: error.message } }; }
};

const appFor = (address = '127.0.0.1') => {
  const app = express();
  app.use((req, _res, next) => { Object.defineProperty(req.socket, 'remoteAddress', { value: address }); next(); });
  app.use(authGate, hostControlRouteGate, express.json());
  app.use('/api/music-video', musicVideoRoutes);
  app.use(errorMiddleware);
  return app;
};
const app = appFor();

const PAGE = '<!doctype html><html><head><link rel="stylesheet" href="style.css"></head><body><script src="portos-mv.js"></script><script src="app.js"></script></body></html>';
const FILES = { 'index.html': PAGE, 'app.js': 'globalThis.portosComposition = { durationSec: 1, fps: 12, width: 1280, height: 720, seek() {} };', 'style.css': 'body { background: url(bg.png); }', 'bg.png': Buffer.from([137, 80, 78, 71]) };

// A symlink member: the central directory carries a Unix S_IFLNK mode.
function withSymlinkMember(zip, name) {
  const buf = Buffer.from(zip);
  for (let at = 0; at < buf.length - 46; at++) {
    if (buf.readUInt32LE(at) !== 0x02014b50) continue;
    const nameLen = buf.readUInt16LE(at + 28);
    if (buf.subarray(at + 46, at + 46 + nameLen).toString() !== name) continue;
    buf.writeUInt16LE((3 << 8) | 20, at + 4);
    buf.writeUInt32LE((0o120777 << 16) >>> 0, at + 38);
  }
  return buf;
}

async function uploadZip(projectId, zip, name = 'doc.zip', target = app) {
  const form = new FormData();
  form.append('file', new Blob([zip], { type: 'application/zip' }), name);
  const encoded = new Request('http://localhost/', { method: 'POST', body: form });
  return request(target).post(`/api/music-video/${projectId}/composition/document/zip`)
    .set('content-type', encoded.headers.get('content-type'))
    .send(Buffer.from(await encoded.arrayBuffer()));
}

async function fetchBytes(path) {
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}${path}`);
    return { status: res.status, headers: Object.fromEntries(res.headers.entries()), bytes: Buffer.from(await res.arrayBuffer()) };
  } finally { await new Promise((resolve) => server.close(resolve)); }
}

const versionsOf = (projectId) => {
  const dir = join(ROOT(), 'music-video', projectId, 'composition');
  return existsSync(dir) ? readdirSync(dir).sort() : [];
};

let project;
beforeEach(async () => {
  overlayChecks.probe.mockReset().mockResolvedValue({ samples: 0, frame: { width: 1280, height: 720 }, scenes: [] });
  auth.enabled = false;
  rmSync(join(ROOT(), 'music-video-projects.json'), { force: true });
  rmSync(join(ROOT(), 'music-video'), { recursive: true, force: true });
  rmSync(join(ROOT(), 'compositions'), { recursive: true, force: true });
  project = await projects.createProject({ name: 'Example Video' });
});
afterEach(settleOverlayChecks);
afterAll(cleanupTempDataRoots);

describe('music-video composition documents', () => {
  it('admits static mark artwork, previews flattened geometry and round-trips renamed marks through the document ZIP', async () => {
    const base = `/api/music-video/${project.id}/composition/document`;
    const svg = '<svg viewBox="5 10 20 20"><g fill="#f80" transform="translate(5 10)"><rect width="20" height="10" rx="2"/></g></svg>';
    for (const forbidden of ['<script/>', '<image/>', '<foreignObject/>', '<path href="https://example.com/mark"/>', '<path fill="url(#paint)"/>']) {
      const refused = await request(app).post(base + '/marks').send({ name: 'Example', svg: `<svg viewBox="0 0 1 1">${forbidden}</svg>` });
      expect(refused.status).toBe(400);
      expect(refused.body.context.details[0].message).toMatch(/SVG/);
    }
    const remote = await request(appFor('192.0.2.10')).post(base + '/marks/author').send({ name: 'Example', description: 'Rounded tile', providerId: 'example', model: 'example' });
    expect(remote.status).toBe(403);
    const uploaded = await request(app).post(base + '/marks').send({ name: 'Tile', svg });
    expect(uploaded.status).toBe(201);
    const mark = uploaded.body.project.marks[0];
    const preview = await fetchBytes(base + '/marks/' + mark.id + '/preview');
    expect(preview.bytes.toString()).toMatch(/<path fill="#f80"[^>]+d="M/);
    expect(preview.bytes.toString()).not.toContain('<rect');
    const renamed = await request(app).patch(base + '/marks/' + mark.id).send({ name: 'Badge' });
    expect(renamed.body.project.marks).toEqual([{ ...mark, name: 'Badge' }]);
    await request(app).post(base + '/template').send({ template: 'layered' });
    const zip = await fetchBytes(base + '/export');
    const removed = await request(app).delete(base + '/marks/' + mark.id);
    expect(removed.body.project.marks).toEqual([]);
    const imported = await uploadZip(project.id, zip.bytes);
    expect(imported.status).toBe(201);
    expect(imported.body.project.marks).toEqual(renamed.body.project.marks);
    const invalid = createZip([{ name: 'index.html', data: Buffer.from(PAGE) }, { name: 'portos-marks.json', data: Buffer.from(JSON.stringify([{ ...mark, svg: '<svg/>' }])) }]);
    expect((await uploadZip(project.id, invalid)).status).toBe(400);
    expect((await projects.getProject(project.id)).composition.document.directory).toBe(imported.body.document.directory);
  });

  it('caps SVG bytes and serializes concurrent uploads of the final project mark', async () => {
    const base = `/api/music-video/${project.id}/composition/document/marks`;
    const svg = '<svg viewBox="0 0 2 2"><circle cx="1" cy="1" r="1"/></svg>';
    const oversized = svg.replace('<circle', '<!--' + 'é'.repeat(32768) + '--><circle');
    expect((await request(app).post(base).send({ name: 'Too large', svg: oversized })).status).toBe(400);
    const marks = Array.from({ length: 23 }, (_, i) => ({ id: `mark-fixture-${i}`, name: `Circle ${i}`, svg }));
    await projects.mutateProjectRecord(project.id, current => ({ project: { ...current, marks } }));
    const outcomes = await Promise.all(['Next', 'Last'].map(name => request(app).post(base).send({ name, svg })));
    expect(outcomes.map(r => r.status).sort()).toEqual([201, 409]);
    expect((await projects.getProject(project.id)).marks).toHaveLength(24);
  });

  // Uniquely catches an import's background probe outliving its test/fixture owner.
  it('returns a background check settlement handle that includes probe cleanup', async () => {
    await projects.mutateProjectRecord(project.id, current => ({ project: { ...current, audioAnalysis: { durationSec: 1 } } }));
    const entered = Promise.withResolvers();
    const cleanup = Promise.withResolvers();
    overlayChecks.probe.mockImplementationOnce(async () => {
      entered.resolve();
      await cleanup.promise;
      return { samples: 0, frame: { width: 1280, height: 720 }, scenes: [] };
    });
    try {
      const imported = await uploadZip(project.id, createZip(Object.entries(FILES).map(([name, data]) => ({ name, data }))));
      expect(imported.status).toBe(201);
      await entered.promise;
      expect((await projects.getProject(project.id)).productionReview.textCheck.status).toBe('running');
      expect(overlayChecks.pending).toHaveLength(1);
      const done = overlayChecks.pending[0];
      expect(done).toBeInstanceOf(Promise);
      let settled = false;
      done.then(() => { settled = true; });
      await Promise.resolve();
      expect(settled).toBe(false);
      cleanup.resolve();
      await settleOverlayChecks();
      expect(settled).toBe(true);
      expect((await projects.getProject(project.id)).productionReview.textCheck.status).toBe('complete');
    } finally {
      cleanup.resolve();
    }
  });

  it('requires host authority before copying a caller-named folder and preserves authorized imports', async () => {
    const source = join(ROOT(), 'compositions', 'example-source');
    await mkdir(source, { recursive: true });
    await writeFile(join(source, 'index.html'), PAGE);
    const path = `/api/music-video/${project.id}/composition/document/directory`;
    const body = { directory: 'compositions/example-source' };
    const before = versionsOf(project.id);
    const denied = await request(appFor('192.0.2.10')).post(path).send(body);
    expect([denied.status, denied.body.code]).toEqual([403, 'HOST_CONTROL_FORBIDDEN']);
    expect(versionsOf(project.id)).toEqual(before);
    const operator = await createSession();
    const agent = await createSession({ label: 'agent' });
    for (const [enabled, address, headers] of [
      [false, '127.0.0.1', {}],
      [true, '192.0.2.10', { Cookie: `portos_auth=${operator.token}` }],
      [true, '127.0.0.1', { Authorization: `Bearer ${agent.token}` }],
    ]) {
      auth.enabled = enabled;
      const pending = request(appFor(address)).post(path);
      for (const [key, value] of Object.entries(headers)) pending.set(key, value);
      const imported = await pending.send(body);
      expect(imported.status, JSON.stringify(imported.body)).toBe(201);
      expect(await readFile(join(ROOT(), imported.body.document.directory, 'index.html'), 'utf8')).toBe(PAGE);
    }
  });

  it('refuses uploaded archives and shipped templates to a remote password-free caller before writing a version', async () => {
    const remote = appFor('192.0.2.10');
    const before = versionsOf(project.id);
    const uploaded = await uploadZip(project.id, createZip(Object.entries(FILES).map(([name, data]) => ({ name, data }))), 'doc.zip', remote);
    expect([uploaded.status, uploaded.body.code]).toEqual([403, 'HOST_CONTROL_FORBIDDEN']);
    const template = await request(remote).post(`/api/music-video/${project.id}/composition/document/template`).send({});
    expect([template.status, template.body.code]).toEqual([403, 'HOST_CONTROL_FORBIDDEN']);
    expect(versionsOf(project.id)).toEqual(before);
  });

  it('requires host control on composition document export while preserving operator downloads and open manifest reads', async () => {
    const created = await request(app).post(`/api/music-video/${project.id}/composition/document/template`).send({ template: 'layered' });
    expect(created.status).toBe(201);
    const exportPath = `/api/music-video/${project.id}/composition/document/export`;
    const mixedCasePath = `/API/Music-Video/${project.id}/Composition/Document/Export/`;
    const remote = appFor('192.0.2.10');

    const remoteGet = await request(remote).get(exportPath);
    expect([remoteGet.status, remoteGet.body.code]).toEqual([403, 'HOST_CONTROL_FORBIDDEN']);
    const remoteMixed = await request(remote).get(mixedCasePath);
    expect([remoteMixed.status, remoteMixed.body.code]).toEqual([403, 'HOST_CONTROL_FORBIDDEN']);
    const remoteHead = await request(remote).head(`${exportPath.toUpperCase()}/`);
    expect(remoteHead.status).toBe(403);

    // Sibling document manifest read stays open on password-free remote requests.
    const remoteManifest = await request(remote).get(`/api/music-video/${project.id}/composition/document`);
    expect(remoteManifest.status).toBe(200);

    // Local loopback operator on password-free install still downloads the ZIP archive.
    const localZip = await fetchBytes(exportPath);
    expect(localZip.status).toBe(200);
    expect(localZip.headers['content-type']).toMatch(/^application\/zip\b/);
    expect(readZipArchive(localZip.bytes).some((entry) => entry.name === 'index.html')).toBe(true);

    // Authenticated remote operator session on password-enabled install still downloads the ZIP archive.
    auth.enabled = true;
    const operator = await createSession();
    const server = await new Promise((resolve) => { const s = appFor('192.0.2.10').listen(0, '127.0.0.1', () => resolve(s)); });
    try {
      const res = await fetch(`http://127.0.0.1:${server.address().port}${exportPath}`, {
        headers: { Cookie: `portos_auth=${operator.token}` },
      });
      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toMatch(/^application\/zip\b/);
      const bytes = Buffer.from(await res.arrayBuffer());
      expect(readZipArchive(bytes).some((entry) => entry.name === 'index.html')).toBe(true);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it.each([
    'musicVideoLayeredEngine.txt', 'musicVideoLayeredEngineBeforeEffects.txt',
    'musicVideoLayeredEngineBeforePlannedCameraControls.txt',
    'musicVideoLayeredEngine11319.txt', 'musicVideoLayeredEngine11406.txt', 'musicVideoLayeredEngineOctober25.txt',
  ])(
    'upgrades the recognized %s engine without rewriting authored files or validating an old review', async fixture => {
    // Historical shipped bytes pin recognition independently of today's engine.
    const legacy = await readFile(new URL(`./fixtures/${fixture}`, import.meta.url));
    const authored = { ...FILES, 'engine.js': legacy, 'generated.js': 'window.PORTOS_MV_GENERATED = { sections: {} };' };
    const imported = await uploadZip(project.id, createZip(Object.entries(authored).map(([name, data]) => ({ name, data }))));
    const original = imported.body.document.directory;
    const dependencies = captureMusicVideoEvidence(imported.body.project);
    const clone = await filmActions.cloneProject(project.id);
    const upgrade = () => request(app).post(`/api/music-video/${project.id}/composition/document/engine/upgrade`).send({ directory: original });
    const attempts = await Promise.all([upgrade(), upgrade()]);
    expect(attempts.map(result => result.status).sort()).toEqual([200, 409]);
    const upgraded = attempts.find(result => result.status === 200);
    expect(upgraded.status).toBe(200);
    expect(upgraded.body.changed).toBe(true);
    expect(upgraded.body.document.directory).not.toBe(original);
    const selected = await projects.getProject(project.id);
    expect(musicVideoDependencyChanges(selected, dependencies).some(change => change.role === 'composition')).toBe(true);
    const exported = await fetchBytes(`/api/music-video/${project.id}/composition/document/export`);
    const files = Object.fromEntries(readZipArchive(exported.bytes).map(entry => [entry.name, entry.read()]));
    for (const [name, data] of Object.entries(authored)) {
      if (name !== 'engine.js') expect(files[name]).toEqual(Buffer.from(data));
    }
    const shipped = await readLayeredEngine();
    expect(files['engine.js']).toEqual(shipped);
    const retained = await request(app).get(`/api/music-video/${clone.id}/composition/document/file?path=engine.js`);
    expect(retained.text).toBe(legacy.toString());
    expect((await upgrade()).status).toBe(409);
    const again = await request(app).post(`/api/music-video/${project.id}/composition/document/engine/upgrade`).send({ directory: selected.composition.document.directory });
    expect(again.body).toMatchObject({ changed: false, document: selected.composition.document });
  });

  // Reconstruct older shipped bytes from the frozen outgoing fixture, never from today's engine.
  const withoutHandheld = (engine) => engine
    .replace(/ {2}\/\/ A person holding the camera: PortOS writes[\s\S]*?\n {2}}\n(?= {2}\/\/ The rig's camera state)/, '')
    .replace('handheldView(scene, cameraView(scene, seg(t, scene.startSec, scene.endSec)), lt)', 'cameraView(scene, seg(t, scene.startSec, scene.endSec))');

  it('explicitly upgrades the shipped engine from before the handheld camera additions', async () => {
    const shipped = (await readLayeredEngine()).toString('utf8');
    const legacy = withoutHandheld(await readFile(new URL('./fixtures/musicVideoLayeredEngineBeforePlannedCameraControls.txt', import.meta.url), 'utf8'));
    expect(createHash('sha256').update(legacy).digest('hex')).toBe('a20bb2cf128153aada5c963baf8af22ca4a5ca72bda56d801b2d41a693cb606e');
    const imported = await uploadZip(project.id, createZip([
      { name: 'index.html', data: PAGE }, { name: 'engine.js', data: legacy },
    ]));
    expect(imported.status).toBe(201);
    const result = await request(app).post(`/api/music-video/${project.id}/composition/document/engine/upgrade`)
      .send({ directory: imported.body.document.directory });
    expect([result.status, result.body.changed]).toEqual([200, true]);
    const upgraded = await request(app).get(`/api/music-video/${project.id}/composition/document/file?path=engine.js`);
    expect(upgraded.text).toBe(shipped);
  });

  it('explicitly upgrades the shipped engine whose card glitch ignored beat-reaction controls', async () => {
    const shipped = (await readLayeredEngine()).toString('utf8');
    const legacy = withoutHandheld(await readFile(new URL('./fixtures/musicVideoLayeredEngineBeforePlannedCameraControls.txt', import.meta.url), 'utf8')).replace('state.reactiveGain * templateEffects(scene).beatReaction);', 'state.reactiveGain);');
    // Pin the exact outgoing bytes, rather than accepting any synthesized engine.
    expect(createHash('sha256').update(legacy).digest('hex')).toBe('4ee3ae7c78bce6d9dde36a1f2336c7bfd899918f359b6a9906b619c07a0bfb1b');
    const imported = await uploadZip(project.id, createZip([
      { name: 'index.html', data: PAGE }, { name: 'engine.js', data: legacy },
    ]));
    expect(imported.status).toBe(201);
    const clone = await filmActions.cloneProject(project.id);
    const result = await request(app).post(`/api/music-video/${project.id}/composition/document/engine/upgrade`)
      .send({ directory: imported.body.document.directory });
    expect(result.status).toBe(200);
    expect(result.body.changed).toBe(true);
    const upgraded = await request(app).get(`/api/music-video/${project.id}/composition/document/file?path=engine.js`);
    expect(upgraded.text).toBe(shipped);
    const retained = await request(app).get(`/api/music-video/${clone.id}/composition/document/file?path=engine.js`);
    expect(retained.text).toBe(legacy);
  });

  it('replaces the unchanged initial still-effect module when upgrading its shipped engine', async () => {
    const legacy = await readFile(new URL('./fixtures/musicVideoLayeredEngine11319.txt', import.meta.url));
    const effects = await readFile(new URL('./fixtures/musicVideoImageEffects11319.txt', import.meta.url));
    const imported = await uploadZip(project.id, createZip([
      { name: 'index.html', data: PAGE }, { name: 'engine.js', data: legacy },
      { name: 'musicVideoImageEffects.js', data: effects },
    ]));
    const upgraded = await request(app).post(`/api/music-video/${project.id}/composition/document/engine/upgrade`)
      .send({ directory: imported.body.document.directory });
    expect(upgraded.status).toBe(200);
    const exported = await fetchBytes(`/api/music-video/${project.id}/composition/document/export`);
    const files = Object.fromEntries(readZipArchive(exported.bytes).map(entry => [entry.name, entry.read()]));
    expect(files['musicVideoImageEffects.js']).toEqual(await readFile(new URL('../lib/musicVideo/musicVideoImageEffects.js', import.meta.url)));
  });

  it('preserves the document when its legacy still-effect module was customized', async () => {
    const legacy = await readFile(new URL('./fixtures/musicVideoLayeredEngine11319.txt', import.meta.url));
    const effects = await readFile(new URL('./fixtures/musicVideoImageEffects11319.txt', import.meta.url));
    const customized = Buffer.concat([effects, Buffer.from('\n// authored customization')]);
    const imported = await uploadZip(project.id, createZip([
      { name: 'index.html', data: PAGE }, { name: 'engine.js', data: legacy },
      { name: 'musicVideoImageEffects.js', data: customized },
    ]));
    const directory = imported.body.document.directory;
    const result = await request(app).post(`/api/music-video/${project.id}/composition/document/engine/upgrade`).send({ directory });
    expect(result.status).toBe(409);
    expect(result.body).toMatchObject({ code: 'COMPOSITION_ENGINE_CUSTOM' });
    expect(result.body.error).toMatch(/still-effect module/);
    expect((await projects.getProject(project.id)).composition.document.directory).toBe(directory);
    const exported = await fetchBytes(`/api/music-video/${project.id}/composition/document/export`);
    const files = Object.fromEntries(readZipArchive(exported.bytes).map(entry => [entry.name, entry.read()]));
    expect(files['engine.js']).toEqual(legacy);
    expect(files['musicVideoImageEffects.js']).toEqual(customized);
  });

  it('retains a compatible shipped still-effect module and its extra export', async () => {
    const legacy = await readFile(new URL('./fixtures/musicVideoLayeredEngineBeforeEffects.txt', import.meta.url));
    const effects = await readFile(new URL('./fixtures/musicVideoImageEffects14277.txt', import.meta.url));
    const imported = await uploadZip(project.id, createZip([
      { name: 'index.html', data: PAGE }, { name: 'engine.js', data: legacy },
      { name: 'musicVideoImageEffects.js', data: effects },
    ]));
    const result = await request(app).post(`/api/music-video/${project.id}/composition/document/engine/upgrade`)
      .send({ directory: imported.body.document.directory });
    expect(result.status).toBe(200);
    const exported = await fetchBytes(`/api/music-video/${project.id}/composition/document/export`);
    const files = Object.fromEntries(readZipArchive(exported.bytes).map(entry => [entry.name, entry.read()]));
    expect(files['musicVideoImageEffects.js']).toEqual(effects);
  });

  it('upgrades an older document carrying the 16f8de61cd still-effect module and engine 106e8a14 to the shipped files', async () => {
    const legacyEngine = await readFile(new URL('./fixtures/musicVideoLayeredEngine14833.txt', import.meta.url));
    const legacyEffects = await readFile(new URL('./fixtures/musicVideoImageEffects16f8de61cd.txt', import.meta.url));
    const shippedEffects = await readFile(new URL('../lib/musicVideo/musicVideoImageEffects.js', import.meta.url));
    const shippedEngine = await readLayeredEngine();
    const imported = await uploadZip(project.id, createZip([
      { name: 'index.html', data: PAGE }, { name: 'engine.js', data: legacyEngine },
      { name: 'musicVideoImageEffects.js', data: legacyEffects },
    ]));
    const result = await request(app).post(`/api/music-video/${project.id}/composition/document/engine/upgrade`)
      .send({ directory: imported.body.document.directory });
    expect(result.status).toBe(200);
    expect(result.body.changed).toBe(true);
    const exported = await fetchBytes(`/api/music-video/${project.id}/composition/document/export`);
    const files = Object.fromEntries(readZipArchive(exported.bytes).map(entry => [entry.name, entry.read()]));
    expect(files['engine.js']).toEqual(shippedEngine);
    expect(files['musicVideoImageEffects.js']).toEqual(shippedEffects);
  });

  it('refuses customized engines, pending candidates and invalid upgrade pointers without changing the document', async () => {
    const legacy = await readFile(new URL('./fixtures/musicVideoLayeredEngine.txt', import.meta.url));
    const imported = await uploadZip(project.id, createZip([{ name: 'index.html', data: PAGE }, { name: 'engine.js', data: Buffer.concat([legacy, Buffer.from('\n// authored customization')]) }]));
    const directory = imported.body.document.directory;
    const path = `/api/music-video/${project.id}/composition/document/engine/upgrade`;
    await projects.mutateProjectRecord(project.id, current => ({ project: { ...current,
      audioAnalysis: { durationSec: 2 }, scenes: [{ sceneId: 'a', startSec: 0, endSec: 2, glitches: [{ atSec: 0.5, style: 'light-leak' }] }],
    } }));
    expect((await previewOf(project.id)).body.code).toBe('DOCUMENT_SELECTED_EFFECTS_UNSUPPORTED');
    const customized = await request(app).post(path).send({ directory });
    expect(customized.status).toBe(409);
    expect(customized.body.code).toBe('COMPOSITION_ENGINE_CUSTOM');
    expect((await request(app).post(path).send({ directory: '../../other' })).status).toBe(400);
    await projects.mutateProjectRecord(project.id, current => ({ project: { ...current, composition: { ...current.composition, documentDraft: current.composition.document } } }));
    expect((await request(app).post(path).send({ directory })).body.code).toBe('COMPOSITION_DRAFT_STALE');
    expect((await projects.getProject(project.id)).composition.document.directory).toBe(directory);
  });

  // Uniquely catches an imported or customized document being cleared to play in the viewer's own browser.
  it('allows native playback only for the unmodified shipped template', async () => {
    const playback = `/api/music-video/${project.id}/composition/document/playback`;
    expect((await request(app).get(playback)).body).toEqual({ native: false, reason: 'no-document' });
    expect((await uploadZip(project.id, createZip(Object.entries(FILES).map(([name, data]) => ({ name, data }))))).status).toBe(201);
    expect((await request(app).get(playback)).body).toEqual({ native: false, reason: 'unrecognized-entrypoint' });
    expect((await request(app).post(`/api/music-video/${project.id}/composition/document/template`).send({})).status).toBe(201);
    const native = (await request(app).get(playback)).body;
    expect(native).toMatchObject({ native: true, data: { render: { width: 1920, height: 1080, fps: 24 }, scenes: expect.any(Array), song: expect.any(Object) } });
    expect(native.data.scenes.every(scene => scene.media === null)).toBe(true);
  });

  // Uniquely catches a successful engine update leaving a stock document on the frame-by-frame player
  // because its helper is an earlier shipped copy, and a really customized helper going unnamed.
  describe('stock-template helpers after an engine update', () => {
    const base = () => `/api/music-video/${project.id}/composition/document`;
    const exportFiles = async () => Object.fromEntries(readZipArchive((await fetchBytes(`${base()}/export`)).bytes).map(entry => [entry.name, entry.read()]));
    const stockFiles = async () => {
      expect((await request(app).post(`${base()}/template`).send({})).status).toBe(201);
      return exportFiles();
    };
    const reupload = async (files) => {
      const imported = await uploadZip(project.id, createZip(Object.entries(files).map(([name, data]) => ({ name, data }))));
      expect(imported.status).toBe(201);
      return imported.body.document.directory;
    };

    it('replaces an earlier shipped helper so playback is native again', async () => {
      const files = await stockFiles();
      const older = await readFile(new URL('./fixtures/musicVideoImageEffects14277.txt', import.meta.url));
      const directory = await reupload({ ...files, 'musicVideoImageEffects.js': older });
      expect((await request(app).get(`${base()}/playback`)).body).toEqual({ native: false, reason: 'custom-helper', file: 'musicVideoImageEffects.js', upgradable: true });
      const upgraded = await request(app).post(`${base()}/engine/upgrade`).send({ directory });
      expect([upgraded.status, upgraded.body.changed, upgraded.body.customHelpers]).toEqual([200, true, []]);
      expect((await request(app).get(`${base()}/playback`)).body.native).toBe(true);
      expect((await exportFiles())['musicVideoImageEffects.js']).toEqual(await readFile(new URL('../lib/musicVideo/musicVideoImageEffects.js', import.meta.url)));
    });

    it('replaces the camera rig shipped before #17890', async () => {
      const files = await stockFiles();
      const shipped = files['cameraRig.js'];
      const older = Buffer.from(shipped.toString().replace('Object.hasOwn(PATHS, id)', 'Object.prototype.hasOwnProperty.call(PATHS, id)'));
      expect(older).not.toEqual(shipped);
      const directory = await reupload({ ...files, 'cameraRig.js': older });
      expect((await request(app).get(`${base()}/playback`)).body).toEqual({ native: false, reason: 'custom-helper', file: 'cameraRig.js', upgradable: true });
      const upgraded = await request(app).post(`${base()}/engine/upgrade`).send({ directory });
      expect([upgraded.status, upgraded.body.changed, upgraded.body.customHelpers]).toEqual([200, true, []]);
      expect((await request(app).get(`${base()}/playback`)).body.native).toBe(true);
      expect((await exportFiles())['cameraRig.js']).toEqual(shipped);
    });

    it('names a really customized helper in the update reply and the playback reply, and keeps its bytes', async () => {
      const files = await stockFiles();
      const customized = Buffer.concat([files['cameraRig.js'], Buffer.from('\n// authored customization')]);
      const directory = await reupload({ ...files, 'cameraRig.js': customized });
      const result = await request(app).post(`${base()}/engine/upgrade`).send({ directory });
      expect([result.status, result.body.changed, result.body.customHelpers]).toEqual([200, false, ['cameraRig.js']]);
      expect((await request(app).get(`${base()}/playback`)).body).toEqual({ native: false, reason: 'custom-helper', file: 'cameraRig.js' });
      expect((await exportFiles())['cameraRig.js']).toEqual(customized);
    });

    it('adds musicVideoDocumentPainters.js and updates index.html when upgrading a previously shipped layered document without altering authored files', async () => {
      const files = await stockFiles();
      const legacy = await readFile(new URL('./fixtures/musicVideoLayeredEngineBeforePlannedCameraControls.txt', import.meta.url));
      const oldIndex = files['index.html'].toString('utf8').replace(
        /<!-- portos-allow-hidden-content: shared document canvas painters --><script type="module">[\s\S]*?<\/script>\n/,
        '',
      );
      expect(oldIndex).not.toContain('PORTOS_MV_DOCUMENT_PAINTERS');
      const { 'musicVideoDocumentPainters.js': _omitted, ...withoutPainters } = files;
      const authored = Buffer.from('/* authored helper */\n');
      const directory = await reupload({ ...withoutPainters, 'index.html': Buffer.from(oldIndex), 'engine.js': legacy, 'custom.js': authored });
      const upgraded = await request(app).post(`${base()}/engine/upgrade`).send({ directory });
      expect([upgraded.status, upgraded.body.changed]).toEqual([200, true]);
      const exported = await exportFiles();
      expect(exported['musicVideoDocumentPainters.js']).toEqual(await readFile(new URL('../lib/musicVideo/musicVideoDocumentPainters.js', import.meta.url)));
      expect(exported['index.html'].toString('utf8')).toContain('PORTOS_MV_DOCUMENT_PAINTERS');
      expect(exported['index.html']).toEqual(files['index.html']);
      expect(exported['custom.js']).toEqual(authored);
    });
  });

  it('reports selected effects as unsupported until the recognized engine is explicitly updated', async () => {
    const legacy = await readFile(new URL('./fixtures/musicVideoLayeredEngineBeforeEffects.txt', import.meta.url));
    const index = '<!doctype html><script src="portos-mv.js"></script><script src="engine.js"></script>';
    const imported = await uploadZip(project.id, createZip([{ name: 'index.html', data: index }, { name: 'engine.js', data: legacy }]));
    const original = imported.body.document.directory;
    await projects.mutateProjectRecord(project.id, current => ({ project: { ...current,
      audioAnalysis: { durationSec: 2 }, scenes: [{ sceneId: 'a', startSec: 0, endSec: 2, glitches: [{ atSec: 0.5, style: 'light-leak' }] }],
    } }));
        const unsupported = await previewOf(project.id);
    expect([unsupported.status, unsupported.body.code]).toEqual([422, 'DOCUMENT_SELECTED_EFFECTS_UNSUPPORTED']);
    expect(unsupported.body.error).toMatch(/in-shot glitches.*Update the layered engine/);
    // The live preview plays anyway and names the shot it draws without its effect.
    expect(await unsupportedDocumentEffects(await projects.getProject(project.id))).toEqual([{ sceneId: 'a', effects: ['glitch'] }]);
    const upgraded = await request(app).post(`/api/music-video/${project.id}/composition/document/engine/upgrade`).send({ directory: original });
    expect(upgraded.body.changed).toBe(true);
    expect((await previewOf(project.id)).status).toBe(200);
    expect(await unsupportedDocumentEffects(await projects.getProject(project.id))).toEqual([]);
  });

  it('asks a document for selected-effects level 2 before it is trusted with wipes', async () => {
    const index = '<!doctype html><script src="portos-mv.js"></script><script src="engine.js"></script>';
    const scenes = [{ sceneId: 'a', startSec: 0, endSec: 1, transitionOut: 'vhs-glitch' }, { sceneId: 'b', startSec: 1, endSec: 2, wipeOut: { style: 'star' } }, { sceneId: 'c', startSec: 2, endSec: 3 }];
    for (const [level, expected] of [[1, [{ sceneId: 'b', effects: ['wipe'] }]], [2, []]]) {
      await uploadZip(project.id, createZip([{ name: 'index.html', data: index }, { name: 'engine.js', data: `// portos-selected-effects: ${level}\n` }]));
      await projects.mutateProjectRecord(project.id, current => ({ project: { ...current, audioAnalysis: { durationSec: 3 }, scenes } }));
      expect(await unsupportedDocumentEffects(await projects.getProject(project.id))).toEqual(expected);
    }
  });

  it('only blocks a document for effect frames inside the song', async () => {
    const legacy = await readFile(new URL('./fixtures/musicVideoLayeredEngineBeforeEffects.txt', import.meta.url));
    const index = '<!doctype html><script src="portos-mv.js"></script><script src="engine.js"></script>';
    await uploadZip(project.id, createZip([{ name: 'index.html', data: index }, { name: 'engine.js', data: legacy }]));
    const untimed = { sceneId: 'unplaced', startSec: null, endSec: null, transitionIn: 'light-leak', glitches: [{ atSec: 0.5, style: 'light-leak' }] };
    await projects.mutateProjectRecord(project.id, current => ({ project: { ...current,
      audioAnalysis: { durationSec: 2 }, scenes: [{ sceneId: 'placed', startSec: 0, endSec: 2 }, untimed],
    } }));
        expect((await previewOf(project.id)).status).toBe(200);
    await projects.mutateProjectRecord(project.id, current => ({ project: { ...current,
      scenes: [current.scenes[0], { ...untimed, startSec: 30, endSec: 32 }],
    } }));
    expect((await previewOf(project.id)).status).toBe(200);
    // A transition centered just beyond the song can still lead into its last frames.
    await projects.mutateProjectRecord(project.id, current => ({ project: { ...current,
      scenes: [current.scenes[0], { ...untimed, startSec: 2.1, endSec: 4 }],
    } }));
    expect((await previewOf(project.id)).body.code).toBe('DOCUMENT_SELECTED_EFFECTS_UNSUPPORTED');
    await projects.mutateProjectRecord(project.id, current => ({ project: { ...current,
      scenes: [current.scenes[0], { ...untimed, startSec: 1, endSec: 2 }],
    } }));
    const unsupported = await previewOf(project.id);
    expect([unsupported.status, unsupported.body.code]).toEqual([422, 'DOCUMENT_SELECTED_EFFECTS_UNSUPPORTED']);
  });

  it('does not block for an end-image effect on a shot without a playable interval', async () => {
    const legacy = await readFile(new URL('./fixtures/musicVideoLayeredEngineBeforeEffects.txt', import.meta.url));
    const index = '<!doctype html><script src="portos-mv.js"></script><script src="engine.js"></script>';
    await uploadZip(project.id, createZip([{ name: 'index.html', data: index }, { name: 'engine.js', data: legacy }]));
    await mkdir(join(ROOT(), 'images'), { recursive: true });
    await writeFile(join(ROOT(), 'images', 'end.png'), 'synthetic end frame');
    await writeFile(join(ROOT(), 'images', 'start.png'), 'synthetic start frame');
    const incomplete = { sceneId: 'unplaced', startSec: 1, endSec: null, visualLayer: 'still', referenceImageId: 'start.png', imageEffect: 'end-fade', imageEffectSec: 0.5, endImageId: 'end.png' };
    await projects.mutateProjectRecord(project.id, current => ({ project: { ...current,
      audioAnalysis: { durationSec: 2 }, scenes: [{ sceneId: 'placed', startSec: 0, endSec: 1 }, incomplete],
    } }));
        expect((await previewOf(project.id)).status).toBe(200);
    await projects.mutateProjectRecord(project.id, current => ({ project: { ...current,
      scenes: [current.scenes[0], { ...incomplete, endSec: 1.9 }],
    } }));
    expect((await previewOf(project.id)).body.code).toBe('DOCUMENT_SELECTED_EFFECTS_UNSUPPORTED');
  });

  it('still detects an end-image effect when a later shot has no playable interval', async () => {
    const legacy = await readFile(new URL('./fixtures/musicVideoLayeredEngineBeforeEffects.txt', import.meta.url));
    const index = '<!doctype html><script src="portos-mv.js"></script><script src="engine.js"></script>';
    await uploadZip(project.id, createZip([{ name: 'index.html', data: index }, { name: 'engine.js', data: legacy }]));
    await mkdir(join(ROOT(), 'images'), { recursive: true });
    await writeFile(join(ROOT(), 'images', 'start.png'), 'synthetic start frame');
    await writeFile(join(ROOT(), 'images', 'end.png'), 'synthetic end frame');
    await projects.mutateProjectRecord(project.id, current => ({ project: { ...current,
      audioAnalysis: { durationSec: 10 }, scenes: [
        { sceneId: 'placed', startSec: 0, endSec: 10, visualLayer: 'still', referenceImageId: 'start.png', imageEffect: 'end-fade', imageEffectSec: 5, endImageId: 'end.png' },
        { sceneId: 'unplaced', startSec: 2, endSec: null },
      ],
    } }));
        expect((await previewOf(project.id)).body.code).toBe('DOCUMENT_SELECTED_EFFECTS_UNSUPPORTED');
  });

  it('preserves source document bytes when a fork imports revised code, including after source removal', async () => {
    const zip = (files) => createZip(Object.entries(files).map(([name, data]) => ({ name, data })));
    const imported = await uploadZip(project.id, zip(FILES));
    expect(imported.status).toBe(201);
    const fork = await request(app).post(`/api/music-video/${project.id}/clone`).send({});
    expect(fork.status).toBe(201);
    const footage = await request(app).post(`/api/music-video/${project.id}/clone`).send({ variant: 'video-generation' });
    expect(footage.status).toBe(201);
    const revised = await uploadZip(fork.body.id, zip({ ...FILES, 'app.js': `${FILES['app.js']}\n// revised drawing` }));
    expect(revised.status).toBe(201);
    expect(revised.body.document.directory).not.toBe(imported.body.document.directory);
    const sourceFile = await request(app).get(`/api/music-video/${project.id}/composition/document/file?path=app.js`);
    expect(sourceFile.text).toBe(FILES['app.js']);
    await request(app).delete(`/api/music-video/${project.id}/composition/document`);
    // The footage variant still owns the immutable original pointer, so GC
    // must retain its bytes even though it currently renders in composed mode.
    const retained = await request(app).get(`/api/music-video/${footage.body.id}/composition/document/file?path=app.js`);
    expect(retained.status).toBe(200);
    expect(retained.text).toBe(FILES['app.js']);
  });

  it('persists validated narrative events and gain caps through the project route, and clears anchors on a song replacement', async () => {
    const event = { id: 'counter', name: 'Count rises', kind: 'counter-change', anchor: { kind: 'time', atSec: 0.51 }, durationSec: 1,
      narrativeFunction: 'Show progress', mediumRationale: 'Exact code counter', fromValue: 3, toValue: 8 };
    const composition = { mode: 'document', narrativeEvents: [event], reactiveSections: [{ sectionId: 'song', gain: 1, maxGain: 0.2 }] };
    const patched = await request(app).patch(`/api/music-video/${project.id}`).send({ composition });
    expect(patched.status).toBe(200);
    expect((await projects.getProject(project.id)).composition).toMatchObject(composition);
    const invalid = await request(app).patch(`/api/music-video/${project.id}`).send({ composition: { ...composition, reactiveSections: [{ sectionId: 'song', gain: 1, maxGain: 2 }] } });
    expect(invalid.status).toBe(400);
    const duplicate = await request(app).patch(`/api/music-video/${project.id}`).send({ composition: { ...composition, narrativeEvents: [event, event] } });
    expect(duplicate.status).toBe(400);
    const replaced = await request(app).patch(`/api/music-video/${project.id}`).send({ trackId: 'track-example' });
    expect(replaced.status).toBe(200);
    expect(replaced.body.composition.narrativeEvents).toEqual([{ ...event, anchor: null }]);
    const invalidRevision = await request(app).post(`/api/music-video/${project.id}/composition/document/events/revise`).send({ expectedDraft: '../../other' });
    expect(invalidRevision.status).toBe(400);
  });

  it('persists a normalized film look through the project route, refuses an unknown control, and clears it with null', async () => {
    const saved = await request(app).patch(`/api/music-video/${project.id}`).send({ filmLook: { preset: 'polaroid', grain: 0.5, exposure: 0.123 } });
    expect(saved.status).toBe(200);
    expect(saved.body.filmLook).toEqual({ ...filmLookPreset('polaroid'), grain: 0.5, exposure: 0.12 });
    expect((await request(app).patch(`/api/music-video/${project.id}`).send({ filmLook: { exposure: 3 } })).status).toBe(400);
    expect((await projects.getProject(project.id)).filmLook).toEqual(saved.body.filmLook);
    expect((await request(app).patch(`/api/music-video/${project.id}`).send({ filmLook: { grain: 0.5, sharpen: 1 } })).status).toBe(400);
    const cleared = await request(app).patch(`/api/music-video/${project.id}`).send({ filmLook: null });
    expect(cleared.status).toBe(200);
    expect(cleared.body.filmLook).toBeNull();
    expect((await projects.getProject(project.id)).filmLook).toBeNull();
  });

  it('persists a normalized opening title card through the project route, refuses an unknown field, and clears it with null', async () => {
    const saved = await request(app).patch(`/api/music-video/${project.id}`).send({ titleCard: { title: '  Example   Song ', artist: 'Example Artist', year: '2026', romanYear: true, startSec: 3, endSec: 2 } });
    expect(saved.status).toBe(200);
    expect(saved.body.titleCard).toMatchObject({ enabled: true, title: 'Example Song', year: '2026', romanYear: true, startSec: 3, endSec: 3.5, position: 'lower-left', font: 'display' });
    expect((await projects.getProject(project.id)).titleCard).toEqual(saved.body.titleCard);
    expect((await request(app).patch(`/api/music-video/${project.id}`).send({ titleCard: { title: 'x', label: 'y' } })).status).toBe(400);
    expect((await request(app).patch(`/api/music-video/${project.id}`).send({ titleCard: { position: 'sideways' } })).status).toBe(400);
    // The slide, the separate fade out and steady drawing pass the strict schema and are stored.
    const moving = await request(app).patch(`/api/music-video/${project.id}`).send({ titleCard: { title: 'Example Song', fadeSec: 1, fadeOutSec: 0.3, slideIn: 'left', slideSec: 1.2, slidePct: 20, steady: true, marginXPct: 12.5, marginYPct: 0 } });
    expect(moving.status).toBe(200);
    expect((await projects.getProject(project.id)).titleCard).toMatchObject({ fadeSec: 1, fadeOutSec: 0.3, slideIn: 'left', slideSec: 1.2, slidePct: 20, steady: true });
    expect(moving.body.titleCard).toMatchObject({ marginXPct: 12.5, marginYPct: 0 });
    expect((await projects.getProject(project.id)).titleCard).toMatchObject({ marginXPct: 12.5, marginYPct: 0 });
    expect((await request(app).patch(`/api/music-video/${project.id}`).send({ titleCard: { marginXPct: -1 } })).status).toBe(400);
    expect((await request(app).patch(`/api/music-video/${project.id}`).send({ titleCard: { marginYPct: 41 } })).status).toBe(400);
    expect((await request(app).patch(`/api/music-video/${project.id}`).send({ titleCard: { slideIn: 'up' } })).status).toBe(400);
    expect((await request(app).patch(`/api/music-video/${project.id}`).send({ titleCard: { slidePct: 0 } })).status).toBe(400);
    const cleared = await request(app).patch(`/api/music-video/${project.id}`).send({ titleCard: null });
    expect(cleared.status).toBe(200);
    expect(cleared.body.titleCard).toBeNull();
  });

  it('imports a zip (one top folder), switches the render style, lists, exports, previews and serves its files inert', async () => {
    const zip = createZip(Object.entries(FILES).map(([name, data]) => ({ name: `my-video/${name}`, data })), { compress: true });
    const created = await uploadZip(project.id, zip, 'my-video.zip');
    expect(created.status).toBe(201);
    const { document } = created.body;
    expect(document).toMatchObject({ entry: 'index.html', source: { kind: 'zip', name: 'my-video.zip' }, files: 4 });
    expect(document.directory).toMatch(new RegExp(`^music-video/${project.id}/composition/doc-`));
    expect(created.body.project.composition).toMatchObject({ mode: 'document', document });
    // Persisted, not just echoed.
    expect((await projects.getProject(project.id)).composition.document).toEqual(document);

    const manifest = await request(app).get(`/api/music-video/${project.id}/composition/document`);
    expect(manifest.body).toMatchObject({ available: true, totalBytes: expect.any(Number) });
    expect(manifest.body.files.map((f) => f.path)).toEqual(['app.js', 'bg.png', 'index.html', 'style.css']);

    const exported = await fetchBytes(`/api/music-video/${project.id}/composition/document/export`);
    expect(exported.status).toBe(200);
    expect(exported.headers['content-type']).toBe('application/zip');
    const round = Object.fromEntries(readZipArchive(exported.bytes).map((entry) => [entry.name, entry.read()]));
    expect(Object.keys(round).sort()).toEqual(Object.keys(FILES).sort());
    expect(round['app.js'].toString()).toBe(FILES['app.js']);

    const preview = await previewOf(project.id);
    expect(preview.status).toBe(200);
    // Self-contained: no network, the stylesheet/script/asset inlined, PORTOS_MV injected, portos-mv.js dropped.
    expect(preview.body.html).toContain("default-src 'none'");
    expect(preview.body.html).toContain('window.PORTOS_MV = ');
    expect(preview.body.html).toContain('__portosFilmLook');
    expect(preview.body.html).toContain(FILES['app.js']);
    expect(preview.body.html).toContain('url("data:image/png;base64,');
    expect(preview.body.html).not.toContain('src="portos-mv.js"');
    expect(preview.body).toMatchObject({ width: 1920, height: 1080, fps: 24 });

    const file = await request(app).get(`/api/music-video/${project.id}/composition/document/file?path=app.js`);
    expect(file.status).toBe(200);
    expect(file.text).toBe(FILES['app.js']);
    expect(file.headers['content-security-policy']).toMatch(/^sandbox;/);
    expect(file.headers['x-content-type-options']).toBe('nosniff');
    const traversal = await request(app).get(`/api/music-video/${project.id}/composition/document/file?path=${encodeURIComponent('../../../music-video-projects.json')}`);
    expect(traversal.status).toBe(400);
  });

  it('serves nested document assets through a canonical root and refuses symlink escapes', async () => {
    const zip = createZip([
      { name: 'index.html', data: PAGE },
      { name: 'assets/sample.txt', data: 'nested fixture' },
    ]);
    const uploaded = await uploadZip(project.id, zip);
    expect(uploaded.status).toBe(201);

    const directory = join(ROOT(), uploaded.body.document.directory);
    const sibling = directory + '-fixture';
    await mkdir(sibling);
    await writeFile(join(sibling, 'sample.txt'), 'outside fixture');
    await symlink(join(directory, 'assets', 'sample.txt'), join(directory, 'linked.txt'), 'file');
    await symlink(sibling, join(directory, 'alias'), 'junction');

    const endpoint = `/api/music-video/${project.id}/composition/document/file`;
    const nested = await request(app).get(`${endpoint}?path=assets/sample.txt`);
    expect(nested.status).toBe(200);
    expect(nested.text).toBe('nested fixture');
    for (const path of ['linked.txt', 'alias/sample.txt']) {
      const refused = await request(app).get(`${endpoint}?path=${path}`);
      expect(refused.status).toBe(404);
      expect(refused.body.code).toBe('NOT_FOUND');
    }
  });

  it('refuses a zip member that climbs out of the document and writes nothing', async () => {
    const zip = createZip([{ name: 'index.html', data: PAGE }, { name: '../../escape.js', data: 'x' }]);
    const res = await uploadZip(project.id, zip);
    expect(res.status).toBe(422);
    expect(res.body.code).toBe('COMPOSITION_DOCUMENT_TRAVERSAL');
    expect(versionsOf(project.id)).toEqual([]);
    expect(existsSync(join(ROOT(), 'escape.js'))).toBe(false);
    expect((await projects.getProject(project.id)).composition).toBeNull();
  });

  it('refuses a zip symlink member', async () => {
    const zip = withSymlinkMember(createZip([{ name: 'index.html', data: PAGE }, { name: 'secrets.json', data: '../../music-video-projects.json' }]), 'secrets.json');
    const res = await uploadZip(project.id, zip);
    expect(res.status).toBe(422);
    expect(res.body.code).toBe('COMPOSITION_DOCUMENT_SYMLINK');
    expect(versionsOf(project.id)).toEqual([]);
  });

  it('copies a folder inside data, refusing symlinks, reserved names and paths outside data', async () => {
    const src = join(ROOT(), 'compositions', 'hand-built');
    await mkdir(join(src, 'assets'), { recursive: true });
    for (const [name, data] of Object.entries(FILES)) await writeFile(join(src, name), data);
    const ok = await request(app).post(`/api/music-video/${project.id}/composition/document/directory`).send({ directory: 'compositions/hand-built' });
    expect(ok.status).toBe(201);
    expect(ok.body.document.source).toEqual({ kind: 'directory', name: 'compositions/hand-built' });

    await symlink(join(ROOT(), 'music-video-projects.json'), join(src, 'assets', 'leak.json'));
    const linked = await request(app).post(`/api/music-video/${project.id}/composition/document/directory`).send({ directory: 'compositions/hand-built' });
    expect(linked.status).toBe(422);
    expect(linked.body.code).toBe('COMPOSITION_DOCUMENT_SYMLINK');
    rmSync(join(src, 'assets', 'leak.json'));

    await writeFile(join(src, 'portos-mv.js'), 'window.PORTOS_MV = {};');
    const reserved = await request(app).post(`/api/music-video/${project.id}/composition/document/directory`).send({ directory: 'compositions/hand-built' });
    expect(reserved.status).toBe(422);
    rmSync(join(src, 'portos-mv.js'));

    const outside = await request(app).post(`/api/music-video/${project.id}/composition/document/directory`).send({ directory: '../elsewhere' });
    expect(outside.status).toBe(400);
    // Only the first import produced a version.
    expect(versionsOf(project.id)).toHaveLength(1);
  });

  // The new template must survive the real importer/module bundler, not merely its enum.
  it('imports the cel module tree without tests and builds a sandboxed preview', async () => {
    const created = await request(app).post(`/api/music-video/${project.id}/composition/document/template`).send({ template: 'cel' });
    expect(created.status).toBe(201);
    expect(created.body.document.source).toEqual({ kind: 'template', name: 'cel' });
    expect((await projects.getProject(project.id)).composition.document).toEqual(created.body.document);
    const dir = join(ROOT(), created.body.document.directory);
    for (const name of ['index.html', 'main.js', 'kit/figure.js', 'kit/stage.js', 'kit/song.js', 'kit/walk.js']) {
      expect(existsSync(join(dir, name)), name).toBe(true);
    }
    const manifest = await request(app).get(`/api/music-video/${project.id}/composition/document`);
    expect(manifest.status).toBe(200);
    expect(manifest.body.files.some(({ path }) => /\.test\.[cm]?js$/.test(path))).toBe(false);
    const preview = await previewOf(project.id);
    expect(preview.status).toBe(200);
    expect(preview.body.html).toContain("default-src 'none'");
    expect(preview.body.html).toContain('window.PORTOS_MV = ');
    expect(preview.body.html).toContain('portosComposition');
    expect(preview.body).toMatchObject({ width: 1920, height: 1080, fps: 24 });
  });

  it('starts from the shipped layered template, and a re-import prunes the version nothing points at', async () => {
    const first = await request(app).post(`/api/music-video/${project.id}/composition/document/template`).send({});
    expect(first.status).toBe(201);
    const dir = join(ROOT(), first.body.document.directory);
    for (const name of ['index.html', 'engine.js', 'fonts/LICENSE-IBM-Plex.txt', 'fonts/LICENSE-Big-Shoulders.txt', 'fonts/big-shoulders-stencil-display-900.woff2']) {
      expect(existsSync(join(dir, name)), name).toBe(true);
    }
    const second = await uploadZip(project.id, createZip(Object.entries(FILES).map(([name, data]) => ({ name, data }))));
    expect(second.status).toBe(201);
    expect(versionsOf(project.id)).toEqual([second.body.document.directory.split('/').pop()]);

    // A PATCH that forges the pointer keeps the stored one.
    const patched = await request(app).patch(`/api/music-video/${project.id}`).send({
      composition: { ...second.body.project.composition, document: { ...second.body.document, directory: first.body.document.directory } },
    });
    expect(patched.status).toBe(200);
    expect(patched.body.composition.document).toEqual(second.body.document);

    const detached = await request(app).delete(`/api/music-video/${project.id}/composition/document`);
    expect(detached.status).toBe(200);
    expect(detached.body.project.composition).not.toHaveProperty('document');
    expect(versionsOf(project.id)).toEqual([]);
    const missing = await request(app).get(`/api/music-video/${project.id}/composition/document/export`);
    expect(missing.status).toBe(409);
    expect(missing.body.code).toBe('COMPOSITION_DOCUMENT_MISSING');
  });

  it('registers every historical still-effect module digest in upgradable or compatible sets', async () => {
    const repoRoot = join(import.meta.filename, '..', '..', '..');
    const relPath = 'server/lib/musicVideo/musicVideoImageEffects.js';
    // Each commit is read at the path it had then: --follow crosses the move out of the flat
    // server/lib (#16561), and an older commit has no file at the current path.
    const commits = execFileSync('git', ['log', '--follow', '--name-only', '--format=@%H', '--', relPath], {
      cwd: repoRoot,
      encoding: 'utf8',
    }).split('@').map((entry) => entry.trim().split('\n').filter(Boolean)).filter((lines) => lines.length === 2)
      .map(([commit, path]) => ({ commit, path }));
    expect(commits.length).toBeGreaterThan(0);

    const currentBytes = await readFile(join(repoRoot, relPath));
    const currentDigest = createHash('sha256').update(currentBytes.toString('utf8').replace(/\r\n?/g, '\n')).digest('hex');

    for (const { commit, path } of commits) {
      const content = execFileSync('git', ['show', `${commit}:${path}`], {
        cwd: repoRoot,
        encoding: 'utf8',
      });
      const digest = createHash('sha256').update(content.replace(/\r\n?/g, '\n')).digest('hex');
      const registered = digest === currentDigest
        || UPGRADABLE_IMAGE_EFFECT_MODULES.has(digest)
        || COMPATIBLE_IMAGE_EFFECT_MODULES.has(digest);
      expect(registered, `Still-effect module digest at commit ${commit.slice(0, 10)} (${digest}) must be registered`).toBe(true);
    }
  });
});
