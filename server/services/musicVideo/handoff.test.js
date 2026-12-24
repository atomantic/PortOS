/**
 * Handoff ZIP bundle (#8978) — buildHandoffBundle exercised against the real
 * file-backed project store and the real gallery image directory, so the
 * archive-content and missing-file reporting are proven against actual bytes
 * on disk rather than a mocked resolver.
 */

import { describe, it, expect, vi, afterAll } from 'vitest';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { makePathsProxy, lazyTempDataRoot, cleanupTempDataRoots } from '../../lib/mockPathsDataRoot.js';
import { collectZipEntries } from '../../lib/zipStream.js';
import { pngBytes } from '../sharing/integration.testFixtures.js';
import sharp from 'sharp';

const ROOT = () => lazyTempDataRoot('mv-handoff-bundle-test-');
vi.mock('../../lib/paths.js', async (importOriginal) => makePathsProxy(await importOriginal(), { dataRoot: ROOT }));
vi.mock('../settings.js', () => ({ getSettings: vi.fn(async () => ({})) }));

const projects = await import('./projects/projects.js');
const filmActions = await import('./projects/projectFilmActions.js');
const { buildHandoffBundle, buildHandoffManifest } = await import('./handoff.js');

afterAll(cleanupTempDataRoots);

function seedImage(name, bytes = pngBytes(name)) {
  mkdirSync(join(ROOT(), 'images'), { recursive: true });
  writeFileSync(join(ROOT(), 'images', name), bytes);
}

// Read every entry out of a zip Buffer via a temp file (collectZipEntries
// streams from disk) and return them as { path: string }.
async function readZipEntries(zipBuf) {
  const zipPath = join(ROOT(), `bundle-${Date.now()}.zip`);
  writeFileSync(zipPath, zipBuf);
  const entries = {};
  await collectZipEntries(zipPath, {
    match: () => true,
    onMatch: (buf, entryPath) => { entries[entryPath] = buf; },
  });
  return entries;
}

describe('buildHandoffBundle', () => {
  it('hands on a photo without the place it was taken, and leaves the gallery file as it is', async () => {
    const photo = await sharp({ create: { width: 8, height: 8, channels: 3, background: 'red' } })
      .withExif({ IFD3: { GPSLatitudeRef: 'N', GPSLatitude: '12/1 34/1 56/1' } }).jpeg().toBuffer();
    seedImage('ref-phone.jpg', photo);
    const project = await projects.createProject({ name: 'Phone Reference' });
    await projects.updateProject(project.id, { visualSpec: { references: [{ imageId: 'ref-phone.jpg', role: 'mood', condition: false }] } });
    const { zip } = await buildHandoffBundle(await projects.getProject(project.id));
    const { exif } = await sharp((await readZipEntries(zip))['references/ref-phone.jpg']).metadata();
    expect(exif).toBeUndefined();
    expect(readFileSync(join(ROOT(), 'images', 'ref-phone.jpg')).equals(photo)).toBe(true);
  });

  it('bundles the manifest, every reference image and each scene\'s selected frame, reporting a missing file rather than failing', async () => {
    seedImage('ref-mood.png');
    seedImage('scene-frame.png');
    // 'ref-deleted.png' is referenced but never written to disk.

    const project = await projects.createProject({ name: 'Bundle Test' });
    const { scenes: [scene] } = await projects.addProjectScenes(project.id, [{ prompt: 'a lighthouse at dusk' }]);
    await projects.updateProject(project.id, {
      visualSpec: {
        references: [
          { imageId: 'ref-mood.png', role: 'mood', condition: false },
          { imageId: 'ref-deleted.png', role: 'style', condition: false },
        ],
      },
    });
    await projects.updateScene(project.id, scene.sceneId, { referenceImageId: 'scene-frame.png' });
    const stored = await projects.getProject(project.id);

    const { manifest, zip } = await buildHandoffBundle(stored);

    // Missing file reported, not thrown.
    expect(manifest.missing).toEqual([{ filename: 'ref-deleted.png', path: 'references/ref-deleted.png' }]);

    const entries = await readZipEntries(zip);
    expect(Object.keys(entries).sort()).toEqual([
      'manifest.json',
      'references/ref-mood.png',
      `scenes/${manifest.scenes[0].fileTag}-scene-frame.png`,
    ].sort());

    expect(entries['references/ref-mood.png'].equals(pngBytes('ref-mood.png'))).toBe(true);
    expect(entries[`scenes/${manifest.scenes[0].fileTag}-scene-frame.png`].equals(pngBytes('scene-frame.png'))).toBe(true);

    // manifest.json inside the zip is the same object buildHandoffBundle returned.
    const manifestInZip = JSON.parse(entries['manifest.json'].toString());
    expect(manifestInZip).toEqual(manifest);
    expect(manifestInZip.format).toBe('portos.music-video.handoff');
  });

  it('never fails for a project with no references or selected frames', async () => {
    const project = await projects.createProject({ name: 'Empty Bundle Test' });
    const { manifest, zip } = await buildHandoffBundle(project);
    expect(manifest.missing).toEqual([]);
    const entries = await readZipEntries(zip);
    expect(Object.keys(entries)).toEqual(['manifest.json']);
  });
});

describe('buildHandoffManifest typography (#8992)', () => {
  it('keeps typography prose out of the exported frame/shot prompts but leaves it in visualSpec', () => {
    const project = {
      id: 'mv-typo', name: 'Typo Project', version: 1,
      // The song's Suno style shapes planning only; it never reaches a generation prompt.
      concept: { prompt: '', style: 'grainy 16mm', songStyle: 'synth-pop, -metal' },
      visualSpec: {
        palette: ['#112233'],
        cameraRules: 'locked-off wides',
        typography: 'condensed sans, all caps, lower-third titles',
        references: [],
      },
      scenes: [{ sceneId: 's1', prompt: 'waves', framePrompt: 'harbor at dawn' }],
    };

    const manifest = buildHandoffManifest(project);

    expect(manifest.visualSpec.typography).toBe('condensed sans, all caps, lower-third titles');
    expect(manifest.scenes[0].framePrompt).toBe('harbor at dawn, grainy 16mm, color palette #112233; camera: locked-off wides');
    expect(manifest.scenes[0].shotPrompt).toBe("waves, grainy 16mm, color palette #112233; camera: locked-off wides, hold the reference frame's lighting, time of day and palette for the whole shot");
    expect(manifest.scenes[0].framePrompt).not.toMatch(/typography/i);
    expect(manifest.scenes[0].shotPrompt).not.toMatch(/typography/i);
  });
});

 it('preserves the authored bible through save, partial edit, clone and handoff', async () => {
   const concept = { universeId: 'u1', universeStyle: 'Ink silhouettes', moodBoardStyle: 'Watercolor', subjects: [
     { id: 'lead', kind: 'character', role: 'protagonist', name: 'Example singer', description: 'Silver coat' },
   ] };
   const p = await projects.createProject({ name: 'Example production', concept });
   await projects.updateProject(p.id, { concept: { style: 'Monochrome' } });
   const saved = await projects.getProject(p.id);
   expect(saved.concept).toEqual({ ...concept, style: 'Monochrome' });
   const clone = await filmActions.cloneProject(p.id, {});
   expect(clone.concept).toEqual(saved.concept);
   await projects.addProjectScenes(p.id, [{ framePrompt: 'A close-up', prompt: 'Slow push in' }]);
   const manifest = buildHandoffManifest(await projects.getProject(p.id));
   expect(manifest.concept.subjects).toEqual(concept.subjects);
   expect(manifest.scenes[0].framePrompt).toContain('Example singer — Silver coat');
   expect(manifest.scenes[0].framePrompt).toContain('Mood board look (palette, lighting and texture only; never its locations, objects or poses): Watercolor');
   // The motion prompt starts from the frame, which already carries the look.
   expect(manifest.scenes[0].shotPrompt).not.toContain('Watercolor');
   expect(manifest.scenes[0].shotPrompt).toContain("hold the reference frame's lighting, time of day and palette for the whole shot");
   expect(manifest.scenes[0].framePrompt).not.toContain('hold the reference frame');
   expect(manifest.scenes[0].shotPrompt).toContain('Universe style: Ink silhouettes');
 });

describe('frame prompt look (mood board people stay out)', () => {
  const scene = { framePrompt: 'An editing bay at night', prompt: 'Slow push in' };
  const boardCaptions = 'Example board image; A young woman with loose hair leans out of a car window\nAmber window light, 35mm grain. She looks into the lens.\nAvoid: people, glossy CG';

  it('drops person sentences from a mood board snapshot', async () => {
    const { sceneFramePrompt } = await import('./handoff.js');
    const prompt = sceneFramePrompt({ concept: { moodBoardStyle: boardCaptions }, visualSpec: {} }, scene);
    expect(prompt).toContain('Amber window light, 35mm grain.');
    expect(prompt).toContain('Avoid: people, glossy CG');
    expect(prompt).not.toMatch(/woman|car window|She looks/);
  });

  it("uses the Cast & Sets director's look instead of the board snapshot", async () => {
    const { sceneFramePrompt } = await import('./handoff.js');
    const project = {
      concept: { moodBoardStyle: boardCaptions },
      visualSpec: {},
      castAndSets: { status: 'approved', direction: { look: 'Hazy window daylight, worn wood, 35mm grain. She stands by the desk.' } },
    };
    const prompt = sceneFramePrompt(project, scene);
    expect(prompt).toContain('Look (palette, light and texture only): Hazy window daylight, worn wood, 35mm grain.');
    expect(prompt).not.toMatch(/Mood board look|Amber window light|She stands|woman/);
    // Skipped Cast & Sets falls back to the (filtered) board snapshot.
    const skipped = sceneFramePrompt({ ...project, castAndSets: { ...project.castAndSets, status: 'skipped' } }, scene);
    expect(skipped).toContain('Amber window light');
    expect(skipped).not.toContain('Hazy window daylight');
  });
});

describe('sceneShotPrompt camera block (#10589)', () => {
  it('appends the four-part camera block for a planned shot, and nothing otherwise', async () => {
    const { sceneShotPrompt } = await import('./handoff.js');
    const { shotCameraPrompt } = await import('../../lib/cameraMovements.js');
    const project = { concept: { prompt: 'Example concept', style: 'ink' } };
    const scene = { sceneId: 's1', prompt: 'a courier leaps between rooftops' };
    const plain = sceneShotPrompt(project, scene);
    const planned = sceneShotPrompt(project, { ...scene, camera: { move: 'crash-zoom', onBeat: true } });
    const block = shotCameraPrompt({ move: 'crash-zoom', onBeat: true });
    expect(plain).not.toContain('Camera movement:');
    expect(planned).toContain(`\n${block}`);
    expect(planned.startsWith(plain.split('\n')[0])).toBe(true);
    expect(sceneShotPrompt(project, { ...scene, camera: { move: 'teleport' } })).toBe(plain);
  });
});

describe('sceneShotPrompt camera picture style', () => {
  const project = {
    concept: { style: 'grainy 16mm' },
    cameras: [{ id: 'old', name: 'Flashback', kind: 'in-world', style: 'sepia, soft focus' }, { id: 'now', name: 'Present', kind: 'observer' }],
  };
  const onCamera = (cameraId) => ({ sceneId: 's1', prompt: 'a lantern swings', shotSheet: { cameraId } });

  it("exports the shot's camera style in place of the project style, in the shot and the frame prompt", async () => {
    const { sceneShotPrompt, sceneFramePrompt } = await import('./handoff.js');
    for (const prompt of [sceneShotPrompt(project, onCamera('old')), sceneFramePrompt(project, onCamera('old'))]) {
      expect(prompt).toContain('sepia, soft focus');
      expect(prompt).not.toContain('grainy 16mm');
    }
    const manifest = buildHandoffManifest({ ...project, id: 'p1', scenes: [onCamera('old')] });
    expect(manifest.scenes[0].shotPrompt).toContain('sepia, soft focus');
    expect(manifest.scenes[0].shotPrompt).not.toContain('grainy 16mm');
  });

  it('keeps the project style for shots on an unstyled camera or no camera', async () => {
    const { sceneShotPrompt } = await import('./handoff.js');
    for (const cameraId of ['now', undefined]) {
      const prompt = sceneShotPrompt(project, onCamera(cameraId));
      expect(prompt).toContain('grainy 16mm');
      expect(prompt).not.toContain('sepia');
    }
  });
});

describe('authoredFramePrompt camera style', () => {
  it("returns the director's words for a prompt that carried a camera style", async () => {
    const { authoredFramePrompt } = await import('./handoff.js');
    const project = { concept: { style: 'grainy 16mm' }, cameras: [{ id: 'old', name: 'Flashback', kind: 'in-world', style: 'sepia, soft focus' }] };
    expect(authoredFramePrompt(project, 'An editing bay at night, sepia, soft focus\nCamera: Flashback.')).toBe('An editing bay at night');
    expect(authoredFramePrompt(project, 'An editing bay at night, grainy 16mm')).toBe('An editing bay at night');
  });
});
