import { describe, expect, it } from 'vitest';
import { classifySetupReadiness, isCapabilityComplete } from './setupReadiness.js';

describe('isCapabilityComplete', () => {
  it('prefers setupComplete over status and falls back to status === ok when setupComplete is omitted', () => {
    expect(isCapabilityComplete(null)).toBe(false);
    expect(isCapabilityComplete({ setupComplete: true, status: 'warn' })).toBe(true);
    expect(isCapabilityComplete({ setupComplete: false, status: 'ok' })).toBe(false);
    expect(isCapabilityComplete({ status: 'ok' })).toBe(true);
    expect(isCapabilityComplete({ status: 'unconfigured' })).toBe(false);
  });
});

describe('classifySetupReadiness', () => {
  it('classifies required and optional capabilities from capabilityMap contract on a fresh install', () => {
    const readiness = classifySetupReadiness({
      setup: { total: 1, ready: 0, remaining: 1, complete: false },
      network: { setup: { nextStep: { id: 'install', title: 'Install Tailscale' } } },
      capabilities: [
        { id: 'network', label: 'Tailscale & HTTPS', status: 'unconfigured', setupRequired: false, setupComplete: false, summary: 'HTTP only' },
        { id: 'providers', label: 'Providers', status: 'unconfigured', setupRequired: true, setupComplete: false, summary: 'No AI providers configured', settingsPath: '/ai' },
      ],
    });

    expect(readiness.required.map((entry) => entry.id)).toEqual(['providers']);
    expect(readiness.optional.map((entry) => entry.id)).toEqual(['network']);
    expect(readiness.missingRequired.map((entry) => entry.id)).toEqual(['providers']);
    expect(readiness.missingLabels).toEqual(['a ready AI provider']);
    expect(readiness.bannerMessage).toBe('Finish setup: a ready AI provider.');
    expect(readiness.hasIncompleteRequired).toBe(true);
    expect(readiness.providers).toMatchObject({ ready: false, required: true, optional: false, settingsPath: '/ai' });
    expect(readiness.network).toMatchObject({ ready: false, required: false, optional: true, settingsPath: '/capabilities' });
  });

  it('keeps dismissSignature unchanged when optional network state changes', () => {
    const base = {
      setup: { total: 1, ready: 0, remaining: 1, complete: false },
      network: { setup: { nextStep: { id: 'install', title: 'Install Tailscale' } } },
      capabilities: [
        { id: 'network', setupRequired: false, setupComplete: false, summary: 'HTTP only' },
        { id: 'providers', setupRequired: true, setupComplete: false, summary: 'No AI providers configured' },
      ],
    };
    const updatedOptional = {
      ...base,
      network: { setup: { nextStep: { id: 'magic-dns', title: 'Enable MagicDNS' } } },
      capabilities: [
        { id: 'network', setupRequired: false, setupComplete: false, summary: 'Tailscale installed' },
        { id: 'providers', setupRequired: true, setupComplete: false, summary: 'No AI providers configured' },
      ],
    };

    expect(classifySetupReadiness(base).dismissSignature).toBe(
      classifySetupReadiness(updatedOptional).dismissSignature,
    );
  });

  it('treats setup as complete when all required capabilities are ready even if optional network is unconfigured', () => {
    const readiness = classifySetupReadiness({
      setup: { total: 1, ready: 1, remaining: 0, complete: true },
      network: { setup: { nextStep: { id: 'install', title: 'Install Tailscale' } } },
      capabilities: [
        { id: 'network', setupRequired: false, setupComplete: false },
        { id: 'providers', setupRequired: true, setupComplete: true },
      ],
    });

    expect(readiness.isSetupComplete).toBe(true);
    expect(readiness.hasIncompleteRequired).toBe(false);
    expect(readiness.missingRequired).toEqual([]);
    expect(readiness.bannerMessage).toBe('');
  });
});
