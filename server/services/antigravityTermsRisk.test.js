import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

vi.mock('./provider/providers.js', () => ({ listProviders: vi.fn(async () => []) }));

const { AGY_AUTH_MODES, agySettingsPath, classifyAgyAuth, getAntigravityReviewerTermsRisk } = await import('./antigravityTermsRisk.js');

let home;
const writeSettings = async (content) => {
  await mkdir(join(home, '.gemini', 'antigravity-cli'), { recursive: true });
  await writeFile(agySettingsPath(home), typeof content === 'string' ? content : JSON.stringify(content));
};
const agyCli = { id: 'antigravity-cli', type: 'cli', command: 'agy', envVars: {} };
const geminiApi = { id: 'gemini-api', type: 'api', endpoint: 'https://generativelanguage.example.com/v1', envVars: {} };

beforeEach(async () => { home = await mkdtemp(join(tmpdir(), 'agy-terms-')); });
afterEach(async () => { await rm(home, { recursive: true, force: true }); });

describe('classifyAgyAuth', () => {
  it('recognizes the documented automation routes and defaults to personal OAuth', () => {
    expect(classifyAgyAuth(null, {})).toBe(AGY_AUTH_MODES.PERSONAL_OAUTH);
    expect(classifyAgyAuth({ auth: { type: 'oauth-personal' } }, {})).toBe(AGY_AUTH_MODES.PERSONAL_OAUTH);
    expect(classifyAgyAuth({ modelProvider: 'gemini' }, {})).toBe(AGY_AUTH_MODES.API_KEY);
    expect(classifyAgyAuth({ auth: { type: 'oauth-business' } }, {})).toBe(AGY_AUTH_MODES.CLOUD);
    expect(classifyAgyAuth({ auth: { type: 'agent-platform' } }, {})).toBe(AGY_AUTH_MODES.CLOUD);
    expect(classifyAgyAuth(null, { AGY_ADC_AUTH: 'true' })).toBe(AGY_AUTH_MODES.ADC);
    expect(classifyAgyAuth(undefined, {})).toBe(AGY_AUTH_MODES.UNKNOWN);
  });

  it('does not treat a bare GEMINI_API_KEY as API-key auth (agy ignores it without modelProvider)', () => {
    expect(classifyAgyAuth(null, { GEMINI_API_KEY: 'example-key' })).toBe(AGY_AUTH_MODES.PERSONAL_OAUTH);
  });
});

describe('getAntigravityReviewerTermsRisk', () => {
  it('flags the agy slug and agy-launching providers on a personal sign-in, never API providers', async () => {
    const risk = await getAntigravityReviewerTermsRisk({ home, env: {}, providers: [agyCli, geminiApi] });
    expect(risk).toEqual({ antigravity: 'personal-oauth', 'provider:antigravity-cli': 'personal-oauth' });
  });

  it('clears every agy reviewer once agy is switched to a Gemini API key', async () => {
    await writeSettings({ modelProvider: 'gemini' });
    expect(await getAntigravityReviewerTermsRisk({ home, env: {}, providers: [agyCli] })).toEqual({});
  });

  it("honors a provider's own envVars over the server environment", async () => {
    const adcCli = { ...agyCli, id: 'agy-adc', envVars: { AGY_ADC_AUTH: '1' } };
    expect(await getAntigravityReviewerTermsRisk({ home, env: {}, providers: [adcCli] })).toEqual({ antigravity: 'personal-oauth' });
  });

  it('reports an unreadable settings file as unknown rather than compliant', async () => {
    await writeSettings('{ not json');
    expect(await getAntigravityReviewerTermsRisk({ home, env: {}, providers: [] })).toEqual({ antigravity: 'unknown' });
  });
});
