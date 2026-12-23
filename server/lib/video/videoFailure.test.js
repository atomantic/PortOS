import { describe, expect, it } from 'vitest';
import { withAccountHint } from '../provider/remoteMediaJobPoll.js';
import { createVideoDiagnosticTail, normalizeHostedFailure, normalizeVideoFailure } from './videoFailure.js';

describe('local video diagnostic privacy boundary', () => {
  it('rejects generic exits and progress, retaining only a bounded useful final cause', () => {
    expect(normalizeVideoFailure('Exit code 1')).toBeNull();
    const tail = createVideoDiagnosticTail();
    tail.push('stderr', 'RuntimeError: obsolete exception\n');
    tail.push('stderr', 'x'.repeat(20000));
    tail.push('stdout', 'STAGE:load-model\nSTATUS:working\nprompt: RuntimeError: invented prose\n');
    expect(tail.failure()?.summary || null).toBeNull();
    tail.push('stderr', '\nRuntimeError: shader compilation failed');
    expect(tail.failure()?.summary || null).toBe('RuntimeError: shader compilation failed');
    tail.push('stderr', "\nKeyError: 'width'");
    expect(tail.failure().summary).toBe('KeyError: redacted diagnostic details');
  });

  it('scrubs conditioning, tokens, credentials and POSIX/Windows paths before identity or display', () => {
    const token = `ghp_${'x'.repeat(30)}`;
    const error = `RuntimeError: failure for invented private prompt at /mock/private/model and C:\\mock\\model token=arbitrary ${token}`;
    const failure = normalizeVideoFailure(error, { prompts: ['invented private prompt'] });
    expect(failure.classification).toBe('runtimeerror');
    expect(failure.cause).not.toMatch(/invented|private|mock|arbitrary|ghp_/);
    expect(failure.cause.length).toBeLessThanOrEqual(240);
    expect(normalizeVideoFailure('RuntimeError: authentication failed password="invented secret words"').cause)
      .toBe('authentication failed [credential]');
    const basic = Buffer.from('example:invented-password').toString('base64');
    const basicFailure = normalizeVideoFailure(`RuntimeError: request failed Authorization: Basic ${basic}`);
    expect(basicFailure.cause).toBe('request failed [credential]');
    expect(basicFailure.signature).toBe(normalizeVideoFailure('RuntimeError: request failed Authorization: Basic changed').signature);
    expect(normalizeVideoFailure('RuntimeError: shape mismatch')).not.toEqual(normalizeVideoFailure('RuntimeError: shader compilation failed'));
    expect(normalizeVideoFailure("ModuleNotFoundError: No module named 'example_runtime'"))
      .toMatchObject({ classification: 'missing-module', cause: 'Python module example_runtime is missing' });
  });
});

it('keeps redacted identifiers distinct and removes entire paths containing spaces', () => {
  const first = normalizeVideoFailure("AttributeError: 'Tokenizer' object has no attribute 'encode'");
  const second = normalizeVideoFailure("AttributeError: 'Pipeline' object has no attribute 'decode'");
  expect(first.cause).toBe(second.cause);
  expect(first.signature).not.toBe(second.signature);
  for (const path of ['/mock/private folder/encoder file', 'C:\\mock\\private folder\\encoder file']) {
    const failure = normalizeVideoFailure(`RuntimeError: Substituted text encoder is missing: ${path}`);
    expect(failure.cause).toBe('Substituted text encoder is missing: [path]');
    expect(failure.signature).toMatch(/^[a-f0-9]{64}$/);
  }
});

describe('hosted provider failure signatures', () => {
  it.each([
    ['not logged in: run the login command', 'auth-required'],
    ['HTTP 401 Unauthorized', 'auth-required'],
    ['image_edit tool is not available', 'tool-unavailable'],
    ['Codex output format may have changed', 'cli-version'],
    ['unrecognized option --example-flag', 'cli-version'],
    ['Restricted Grok render could not save the image', 'save-denied'],
    ['Native save refused', 'save-denied'],
    ['example provider exploded oddly', 'other'],
  ])('classifies %j as %s', (error, classification) => {
    expect(normalizeHostedFailure(error)).toMatchObject({ classification });
  });

  it.each([
    'HTTP 429 Too Many Requests',
    'Your quota will reset after 2h26m1s',
    'image generation timed out',
    'connect ECONNRESET 203.0.113.9:443',
    'safety filter triggered',
    'Grok returned no image: the model declined',
    'Canceled while running',
    '',
  ])('never counts %j toward a hold', (error) => {
    expect(normalizeHostedFailure(error)).toBeNull();
  });

  it('matches one fault when each failure names its own billed render', () => {
    const signature = (requestId) => normalizeHostedFailure(withAccountHint('Example download failed: HTTP 404', { requestId }, 'Example')).signature;
    expect(signature('render-Ab12')).toBe(signature('render-429-xyz'));
  });

  it('matches one fault across ids, numbers, paths and prompt text but separates different faults', () => {
    const make = (n, id) => normalizeHostedFailure(
      `image_edit tool is not available for job ${id} (attempt ${n}) while drawing invented prompt words at /mock/out/${n}.png`,
      { prompts: ['invented prompt words'] });
    const a = make(1, '3f2b8c1e-aaaa-4bbb-8ccc-1234567890ab');
    const b = make(2, '9d1e7a22-bbbb-4ccc-9ddd-ba0987654321');
    expect(a.signature).toBe(b.signature);
    expect(a.cause).not.toMatch(/invented|\/mock|3f2b8c1e/);
    expect(a.cause.length).toBeLessThanOrEqual(240);
    expect(normalizeHostedFailure('image_gen tool is not available').signature).not.toBe(a.signature);
  });
});
