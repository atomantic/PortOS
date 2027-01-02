import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { join } from 'node:path';
import { mkdir, mkdtemp, rm, symlink, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import sharp from 'sharp';
import { portraitDesignInputSchema, portraitGeometry, portraitPlanSchema, portraitBandSvg } from '../../lib/film/portraitDesign.js';

const fixture = await mkdtemp(join(tmpdir(), 'portrait-proof-'));
const images = join(fixture, 'images');
vi.mock('../../lib/fileUtils.js', async original => ({ ...await original(), PATHS: { ...(await original()).PATHS, images } }));
const { findFfmpeg, findFfprobe, runFfmpegProcess } = await import('../../lib/ffmpeg.js');
const { portraitMediaFacts, renderPortraitPresentation, portraitFileStamp, assertPortraitMediaMatch } = await import('./portraitDesignRender.js');
const bin = await findFfmpeg();
const probe = await findFfprobe();
const source = join(fixture, 'source.mp4');
const band = { background: '#123456', accent: '#778899', foreground: '#FFFFFF', title: 'Sample <&>', subtitle: 'Text', motif: 'rings' };
const plan = { top: band, bottom: band, rationale: 'A cohesive design.' };

beforeAll(async () => { await mkdir(images); });
afterAll(() => rm(fixture, { recursive: true, force: true }));

it('only admits bounded declarative design and intentional artwork inputs', () => {
  expect(portraitPlanSchema.safeParse(plan).success).toBe(true);
  expect(portraitPlanSchema.safeParse({ ...plan, shell: 'invalid' }).success).toBe(false);
  expect(portraitPlanSchema.safeParse({ ...plan, top: { ...band, background: 'url(https://example.test)' } }).success).toBe(false);
  expect(portraitBandSvg(band, 555).toString()).toContain('Sample &lt;&amp;&gt;');
  expect(portraitDesignInputSchema.safeParse({ brief:'Design', artwork:{top:'../outside.png',bottom:'b.png'} }).success).toBe(false);
  expect(portraitDesignInputSchema.safeParse({ brief:'Design', artwork:{top:'a.png',bottom:'b.png'}, providerId:'cli',model:'model' }).success).toBe(false);
  expect(portraitGeometry({width:1280,height:960})).toEqual({width:1080,height:1920,pictureWidth:1080,pictureHeight:810,top:555,bottom:555});
  expect(portraitGeometry({width:1080,height:1920})).toBeNull();
});

describe.skipIf(!bin || !probe)('real FFmpeg portrait proof', () => {
  beforeAll(async () => {
    const created = await runFfmpegProcess({ bin, args:['-v','error','-f','lavfi','-i','color=red:size=320x240:rate=24:duration=1','-f','lavfi','-i','sine=frequency=440:sample_rate=48000:duration=1','-c:v','libx264','-pix_fmt','yuv420p','-c:a','aac','-n',source] });
    expect(created.ok).toBe(true);
  });
  it('keeps all frames, source aspect and decoded audio from exact 4:3 master with distinct reviewed bands', async () => {
    const directory = join(fixture, 'artwork'); await mkdir(directory);
    await sharp({create:{width:1080,height:555,channels:3,background:'#0000ff'}}).png().toFile(join(images,'top.png'));
    await sharp({create:{width:1080,height:555,channels:3,background:'#00ff00'}}).png().toFile(join(images,'bottom.png'));
    const facts = await portraitMediaFacts(source);
    const output = join(directory, 'output.mp4');
    const result = await renderPortraitPresentation({ sourcePath:source, source:facts, artwork:{top:'top.png',bottom:'bottom.png'}, directory, output });
    expect(result.facts).toMatchObject({ width:1080,height:1920,frames:24,fps:24,audio:facts.audio });
    const frame = join(directory,'frame.png');
    expect((await runFfmpegProcess({bin,args:['-v','error','-i',output,'-frames:v','1','-n',frame]})).ok).toBe(true);
    const {data,info} = await sharp(frame).removeAlpha().raw().toBuffer({resolveWithObject:true});
    const pixel = (x,y) => [...data.subarray((y*info.width+x)*info.channels,(y*info.width+x)*info.channels+3)];
    expect(pixel(540,100)[2]).toBeGreaterThan(200);
    expect(pixel(540,556)[0]).toBeGreaterThan(200); // exact odd-offset central picture
    expect(pixel(540,1363)[0]).toBeGreaterThan(200);
    expect(pixel(540,1800)[1]).toBeGreaterThan(200);
  }, 60_000);
  it('renders validated declarative bands, refuses a mismatching proof and symlink artwork', async () => {
    const directory = join(fixture,'plan'); await mkdir(directory);
    const facts = await portraitMediaFacts(source);
    const output = join(directory,'output.mp4');
    const result = await renderPortraitPresentation({sourcePath:source,source:facts,plan,directory,output});
    expect(result.facts.frames).toBe(facts.frames);
    expect(() => assertPortraitMediaMatch(facts,{...result.facts, frames:facts.frames-1},result.geometry)).toThrow(/did not preserve/);
    await symlink(join(images,'top.png'),join(images,'symlink.png'));
    await expect(portraitFileStamp(join(images,'symlink.png'),images)).rejects.toThrow(/regular file/);
    const rejected = join(fixture,'reject'); await mkdir(rejected);
    await expect(renderPortraitPresentation({sourcePath:source,source:facts,artwork:{top:'symlink.png',bottom:'bottom.png'},directory:rejected,output:join(rejected,'bad.mp4')})).rejects.toThrow(/regular file/);
  }, 60_000);
  it('checks exact decoded frames and presentation timing, rejecting a delayed copied audio stream', async () => {
    const { verifyAuthoredPortrait } = await import('./portraitImportProof.js');
    const directory=join(fixture,'authored-clock'); await mkdir(directory);
    const facts=await portraitMediaFacts(source);
    const reference=join(directory,'reference.mp4');
    await renderPortraitPresentation({sourcePath:source,source:facts,plan,directory,output:reference});
    const verified=await verifyAuthoredPortrait({sourcePath:source,candidatePath:reference,referencePath:reference,frameCount:facts.frames});
    expect(verified).toMatchObject({method:'exact-decoded-replay-v1',frames:24,maxPresentationDriftSec:0});
    const delayed=join(directory,'delayed.mp4');
    expect((await runFfmpegProcess({bin,args:['-v','error','-i',reference,'-itsoffset','0.030','-i',reference,'-map','0:v:0','-map','1:a:0','-c','copy','-n',delayed]})).ok).toBe(true);
    await expect(verifyAuthoredPortrait({sourcePath:source,candidatePath:delayed,referencePath:reference,frameCount:facts.frames})).rejects.toThrow(/timing/);
  },60_000);

  it('accepts explicitly omitted SAR only with agreeing canonical and MP4 display geometry, never an explicit non-square aspect', async () => {
    const omitted=join(fixture,'omitted-sar.mp4');
    const anamorphic=join(fixture,'anamorphic.mp4');
    for(const [path,sar] of [[omitted,'0'],[anamorphic,'2/1']]){
      expect((await runFfmpegProcess({bin,args:['-v','error','-f','lavfi','-i','color=red:size=320x240:rate=24:duration=1','-vf',`setsar=${sar}`,'-c:v','libx264','-pix_fmt','yuv420p','-n',path]})).ok).toBe(true);
    }
    const canvas={width:320,height:240};
    await expect(portraitMediaFacts(omitted)).rejects.toThrow(/square pixels/);
    await expect(portraitMediaFacts(omitted,{canonicalCanvas:{width:640,height:480}})).rejects.toThrow(/square pixels/);
    await expect(portraitMediaFacts(anamorphic,{canonicalCanvas:canvas})).rejects.toThrow(/square pixels/);
    await expect(portraitMediaFacts(omitted,{canonicalCanvas:canvas})).resolves.toMatchObject({width:320,height:240,pixelAspectEvidence:'canonical-square-canvas-omitted-sar'});
    const rotated=join(fixture,'rotated.mp4');
    expect((await runFfmpegProcess({bin,args:['-v','error','-display_rotation','90','-i',omitted,'-c','copy','-n',rotated]})).ok).toBe(true);
    await expect(portraitMediaFacts(rotated,{canonicalCanvas:canvas})).rejects.toThrow(/square pixels/);
  },60_000);

  it('rejects altered MP4 display dimensions or matrices even when the video raster and decoded samples remain unchanged', async () => {
    const { verifyAuthoredPortrait } = await import('./portraitImportProof.js');
    const { readMp4TrackSize } = await import('../../lib/video/mp4TrackSize.js');
    const directory=join(fixture,'authored-display'); await mkdir(directory);
    const facts=await portraitMediaFacts(source);
    const reference=join(directory,'reference.mp4');
    await renderPortraitPresentation({sourcePath:source,source:facts,plan,directory,output:reference});
    expect(await readMp4TrackSize(reference,{strictIdentity:true})).toEqual({width:1080,height:1920});
    const original=await readFile(reference);
    // FFmpeg writes the video track first. Assert the exact header and fixed
    // point dimensions before mutating only its presentation metadata.
    const body=original.indexOf(Buffer.from('tkhd'))+4;
    expect(body).toBeGreaterThan(4);
    const base=body+(original[body]===1?12:0);
    expect(original.readUInt32BE(base+76)).toBe(1080*65536);
    expect(original.readUInt32BE(base+80)).toBe(1920*65536);
    for(const [name,patch] of [
      ['half-width', bytes=>bytes.writeUInt32BE(540*65536,base+76)],
      ['fractional-width', bytes=>bytes.writeUInt32BE(1080*65536+1,base+76)],
      ['scale', bytes=>bytes.writeInt32BE(32768,base+40)],
      ['mirror', bytes=>bytes.writeInt32BE(-65536,base+40)],
      ['translate', bytes=>bytes.writeInt32BE(65536,base+64)],
    ]){
      const candidate=join(directory,`${name}.mp4`);
      const bytes=Buffer.from(original); patch(bytes); await writeFile(candidate,bytes);
      if(name==='half-width'){
        expect(await readMp4TrackSize(candidate)).toEqual({width:540,height:1920});
        expect(await portraitMediaFacts(candidate)).toMatchObject({width:1080,height:1920,frames:24,audio:facts.audio});
      }
      await expect(verifyAuthoredPortrait({sourcePath:source,candidatePath:candidate,referencePath:reference,frameCount:facts.frames})).rejects.toThrow(/track display geometry or transform/);
    }
  },60_000);

});
