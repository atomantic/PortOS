import { describe, expect, it } from 'vitest';
import { buildHostedVideoDisclosure } from './hostedVideoDisclosure.js';
import { getGoogleVideoModel } from './googleVideoModels.js';
import { getHiggsfieldVideoModel } from './higgsfieldVideoModels.js';
import { getRunwayVideoModel } from './runwayVideoModels.js';
import { VIVIX_AVATAR_MODEL, getVivixVideoModel } from './vivixVideoModels.js';

describe('buildHostedVideoDisclosure', () => {
  it('returns null for local / non-hosted lanes', () => {
    expect(buildHostedVideoDisclosure({ lane: { hostedLane: null }, mode: 'text' })).toBeNull();
  });

  it('prices a restored non-default fal model with non-default duration, resolution, and audio on', () => {
    const disclosure = buildHostedVideoDisclosure({
      lane: { hostedLane: 'fal' },
      mode: 'image',
      width: 768,
      height: 512,
      fal: {
        falClip: {
          modelId: 'fal-ai/veo3.1/fast/image-to-video',
          duration: '6',
          resolution: '4k',
          generateAudio: true,
        },
      },
    });

    expect(disclosure.providerLabel).toBe('fal.ai');
    expect(disclosure.modelLabel).toMatch(/Veo 3\.1 Fast/i);
    expect(disclosure.specItems).toEqual(['6s', '4k', 'Audio on']);
    expect(disclosure.costLabel).toBe('Est. $2.10/clip list price');
    expect(disclosure.costUnknown).toBe(false);
    expect(disclosure.billingNote).toBe('Counts against your fal.ai balance');
    expect(disclosure.modelOverride).toBe(disclosure.modelLabel);
    expect(disclosure.clipOverride).toBe('6s · 4k · Audio on');
  });

  it('marks an uncatalogued fal endpoint as explicitly unknown cost', () => {
    const disclosure = buildHostedVideoDisclosure({
      lane: { hostedLane: 'fal' },
      mode: 'text',
      width: 768,
      height: 512,
      fal: {
        falClip: {
          modelId: 'example/custom-video',
          duration: '7',
          resolution: '',
          generateAudio: false,
        },
      },
    });

    expect(disclosure.modelLabel).toBe('example/custom-video');
    expect(disclosure.specItems).toEqual(['7s']);
    expect(disclosure.costLabel).toBe('Cost unknown');
    expect(disclosure.costUnknown).toBe(true);
    expect(disclosure.billingNote).toBe('Counts against your fal.ai balance');
  });

  it('surfaces Runway list price and credit wording, plus unknown cost for unpriced models', () => {
    const priced = buildHostedVideoDisclosure({
      lane: { hostedLane: 'runway' },
      mode: 'text',
      runway: {
        runwayModel: getRunwayVideoModel('gen4.5'),
        runwaySpecial: false,
        runwayClip: { modelId: 'gen4.5', duration: '', resolution: '' },
      },
    });
    expect(priced.providerLabel).toBe('Runway');
    expect(priced.costLabel).toBe('Est. $0.60/clip list price');
    expect(priced.costUnknown).toBe(false);
    expect(priced.billingNote).toBe('Counts against your Runway credits');

    const unknown = buildHostedVideoDisclosure({
      lane: { hostedLane: 'runway' },
      mode: 'video-edit',
      runway: {
        runwayModel: { id: 'custom-unpriced', label: 'Custom Runway' },
        runwaySpecial: true,
        runwayClip: { modelId: 'custom-unpriced', duration: '', resolution: '' },
      },
    });
    expect(unknown.costLabel).toBe('Cost unknown');
    expect(unknown.costUnknown).toBe(true);
    expect(unknown.billingNote).toBe('Counts against your Runway credits');
  });

  it('shows the batch total alongside per-clip price when multiple paid clips are queued', () => {
    const falBatch = buildHostedVideoDisclosure({
      lane: { hostedLane: 'fal' },
      mode: 'image',
      width: 768,
      height: 512,
      batchSize: 3,
      fal: {
        falClip: {
          modelId: 'fal-ai/veo3.1/fast/image-to-video',
          duration: '6',
          resolution: '4k',
          generateAudio: true,
        },
      },
    });
    expect(falBatch.costLabel).toBe('Est. $6.30 total (3 × $2.10/clip list price)');

    const runwayBatch = buildHostedVideoDisclosure({
      lane: { hostedLane: 'runway' },
      mode: 'text',
      batchSize: 2,
      runway: {
        runwayModel: getRunwayVideoModel('gen4.5'),
        runwaySpecial: false,
        runwayClip: { modelId: 'gen4.5', duration: '', resolution: '' },
      },
    });
    expect(runwayBatch.costLabel).toBe('Est. $1.20 total (2 × $0.60/clip list price)');
  });

  it('preserves credit and quota wording for Grok, Gemini, Reactor, Higgsfield, Google Veo, and Vivix', () => {
    const grok = buildHostedVideoDisclosure({
      lane: { hostedLane: 'grok' },
      mode: 'text',
      width: 768,
      height: 512,
      grok: { grokDuration: 20 },
    });
    expect(grok.billingNote).toBe('Counts against your Grok plan');
    expect(grok.specItems[0]).toContain('20s');

    const gemini = buildHostedVideoDisclosure({
      lane: { hostedLane: 'gemini' },
      mode: 'image',
      width: 768,
      height: 512,
    });
    expect(gemini.billingNote).toBe('Counts against your signed-in Google account');

    const reactor = buildHostedVideoDisclosure({
      lane: { hostedLane: 'reactor' },
      mode: 'text',
      reactor: { reactorSeconds: 10, reactorAspect: '9:16' },
    });
    expect(reactor.billingNote).toBe('Counts against your reactor.inc balance');
    expect(reactor.specItems).toEqual(['10s', '9:16']);

    const higgsfieldModel = getHiggsfieldVideoModel('kling-3.0');
    const higgsfield = buildHostedVideoDisclosure({
      lane: { hostedLane: 'higgsfield' },
      mode: 'text',
      higgsfield: { higgsfieldModel, higgsfieldClip: { modelId: higgsfieldModel?.id || '', duration: '', resolution: '', generateAudio: false } },
    });
    expect(higgsfield.billingNote).toBe('Billed to your Higgsfield account');

    const googleModel = getGoogleVideoModel('veo-3.1-fast-generate-001');
    const google = buildHostedVideoDisclosure({
      lane: { hostedLane: 'google' },
      mode: 'text',
      google: { googleModel, googleClip: { modelId: googleModel?.id || '', duration: '', resolution: '', generateAudio: false } },
    });
    expect(google.billingNote).toBe('Billed to your Google Cloud account');

    const vivixModel = getVivixVideoModel('w1.2-fast');
    const vivix = buildHostedVideoDisclosure({
      lane: { hostedLane: 'vivix' },
      mode: 'text',
      vivix: { vivixModel, vivixAvatar: false, vivixClip: { modelId: vivixModel?.id || '', duration: '', resolution: '' } },
    });
    expect(vivix.billingNote).toBe('Spends W credits');

    const vivixAvatar = buildHostedVideoDisclosure({
      lane: { hostedLane: 'vivix' },
      mode: 'image',
      vivix: { vivixModel: VIVIX_AVATAR_MODEL, vivixAvatar: true, vivixClip: { modelId: VIVIX_AVATAR_MODEL.id, duration: '', resolution: '' } },
    });
    expect(vivixAvatar.billingNote).toBe('Spends A credits');
    expect(vivixAvatar.costLabel).toContain('A credits/s');
  });
});
