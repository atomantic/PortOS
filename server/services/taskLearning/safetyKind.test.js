import { describe, it, expect } from 'vitest';
import {
  classifySafetyKind,
  requiresSafetyApproval,
  REVERSIBLE_SAFETY_KIND,
  OUTWARD_SAFETY_KINDS,
  DEFAULT_ALWAYS_APPROVE_KINDS,
  NO_SIGNATURE_BASIS
} from './safetyKind.js';

// Pure classifier for the safety-kind gate (#2440, #21706). It names what a task
// does outside the install; the default held kinds are the ones that act in
// public as the user. Every branch is exercised directly — no I/O.

describe('classifySafetyKind (#2440)', () => {
  it('defaults internal improvement work to reversible', () => {
    for (const key of ['self-improve:code-review', 'app-improve:dependency-audit', 'self-improve:refactor', 'internal']) {
      const out = classifySafetyKind({ taskTypeKey: key, metadata: { analysisType: 'refactor' } });
      expect(out.kind).toBe(REVERSIBLE_SAFETY_KIND);
      expect(out.outwardFacing).toBe(false);
    }
  });

  it('returns reversible for empty/no input', () => {
    expect(classifySafetyKind().kind).toBe(REVERSIBLE_SAFETY_KIND);
    expect(classifySafetyKind({}).outwardFacing).toBe(false);
    expect(classifySafetyKind({ metadata: null }).kind).toBe(REVERSIBLE_SAFETY_KIND);
  });

  it('honors an explicit metadata.safetyKind override (outward)', () => {
    const out = classifySafetyKind({ taskTypeKey: 'self-improve:refactor', metadata: { safetyKind: 'Content' } });
    expect(out.kind).toBe('content'); // normalized lowercase
    expect(out.outwardFacing).toBe(true);
    expect(out.reason).toContain('explicit');
  });

  it('treats an explicit but unknown safetyKind as reversible (not in outward set)', () => {
    const out = classifySafetyKind({ metadata: { safetyKind: 'proposal-draft' } });
    expect(out.kind).toBe('proposal-draft');
    expect(out.outwardFacing).toBe(false);
  });

  it('honors metadata.outwardFacing boolean flags in both directions', () => {
    expect(classifySafetyKind({ metadata: { outwardFacing: true } }).outwardFacing).toBe(true);
    // outwardFacing:false wins even when a keyword signature would otherwise fire
    const forced = classifySafetyKind({ taskTypeKey: 'publish:blog', metadata: { outwardFacing: false } });
    expect(forced.kind).toBe(REVERSIBLE_SAFETY_KIND);
    expect(forced.outwardFacing).toBe(false);
  });

  it('classifies boolean capability hints', () => {
    expect(classifySafetyKind({ metadata: { federatesRecords: true } }).kind).toBe('federation');
    expect(classifySafetyKind({ metadata: { publishesToPeers: true } }).kind).toBe('federation');
    expect(classifySafetyKind({ metadata: { publishesContent: true } }).kind).toBe('content');
    expect(classifySafetyKind({ metadata: { opensExternalPr: true } }).kind).toBe('external-pr');
  });

  it('classifies via keyword signatures on the task-type key / description', () => {
    expect(classifySafetyKind({ taskTypeKey: 'app-improve:federate-records' }).kind).toBe('federation');
    expect(classifySafetyKind({ taskTypeKey: 'open-upstream-pr' }).kind).toBe('external-pr');
    expect(classifySafetyKind({ metadata: { taskDescription: 'Draft a social-media post' } }).kind).toBe('content');
  });

  it('classifies email and messages sent from the user\'s account as outbound-message', () => {
    for (const input of [
      { taskTypeKey: 'auto-send-outbound-message' },
      { taskTypeKey: 'app-improve:send-email-digest' },
      { taskTypeKey: 'email-reply' },
      { taskTypeKey: 'outbound-email' },
      { metadata: { taskDescription: 'Send an email to the venue confirming the date' } },
      { metadata: { taskDescription: 'Sends e-mails for unanswered threads' } }
    ]) {
      expect(classifySafetyKind(input), JSON.stringify(input)).toMatchObject({ kind: 'outbound-message', outwardFacing: true });
    }
  });

  it('does not treat reading or triaging mail as an outbound message', () => {
    for (const input of [
      { taskTypeKey: 'app-improve:email-triage' },
      { taskTypeKey: 'inbox-summary' },
      { metadata: { taskDescription: 'Summarize unread email and file follow-ups' } }
    ]) {
      expect(classifySafetyKind(input).kind, JSON.stringify(input)).toBe(REVERSIBLE_SAFETY_KIND);
    }
  });

  it('classifies public media publication as publish', () => {
    for (const input of [
      { taskTypeKey: 'app-improve:publish-to-youtube' },
      { taskTypeKey: 'suno-publish' },
      { taskTypeKey: 'youtube-upload' },
      { taskTypeKey: 'publish-video' },
      { metadata: { taskDescription: 'Upload the final cut to YouTube' } },
      { metadata: { taskDescription: 'Release the finished song on Suno' } },
      { metadata: { taskDescription: 'Upload and go live with the album' } }
    ]) {
      expect(classifySafetyKind(input), JSON.stringify(input)).toMatchObject({ kind: 'publish', outwardFacing: true });
    }
  });

  it('treats a release, deploy or go-live of the user\'s own software as reversible', () => {
    for (const input of [
      { taskTypeKey: 'app-improve:release-check' },
      { taskTypeKey: 'self-improve:do-release', metadata: { taskDescription: '[Improvement: PortOS] Do Release' } },
      { taskTypeKey: 'app-improve:do-release' },
      { metadata: { analysisType: 'do-release' } },
      { taskTypeKey: 'pre-release-audit' },
      { taskTypeKey: 'publish-release' },
      { taskTypeKey: 'cut-release' },
      { taskTypeKey: 'go-live' },
      { metadata: { taskDescription: 'Do release of the mobile build' } },
      { metadata: { taskDescription: 'Deploy the site to production' } },
      { metadata: { taskDescription: 'Publish the package to the registry' } },
      { metadata: { taskDescription: 'Write release notes for the Suno adapter' } }
    ]) {
      const out = classifySafetyKind(input);
      expect(out.kind, JSON.stringify(input)).toBe(REVERSIBLE_SAFETY_KIND);
      expect(out.outwardFacing).toBe(false);
    }
  });

  it('says which step answered, so a caller can tell a keyword miss from a declared kind', () => {
    const basisOf = (input) => classifySafetyKind(input).basis;
    expect(basisOf({ taskTypeKey: 'self-improve:weekly-digest' })).toBe(NO_SIGNATURE_BASIS);
    expect(basisOf()).toBe(NO_SIGNATURE_BASIS);
    expect(basisOf({ taskTypeKey: 'app-improve:social-media-post' })).toBe('signature');
    expect(basisOf({ metadata: { publishesContent: true } })).toBe('capability');
    // A declared `reversible` is the task's own statement, not a keyword miss.
    for (const metadata of [{ safetyKind: 'reversible' }, { outwardFacing: false }, { outwardFacing: true }, { safetyKind: 'content' }]) {
      expect(basisOf({ taskTypeKey: 'self-improve:weekly-digest', metadata }), JSON.stringify(metadata)).toBe('explicit');
    }
  });

  it('names every kind a signature or hint can produce in OUTWARD_SAFETY_KINDS', () => {
    expect([...OUTWARD_SAFETY_KINDS].sort()).toEqual(['content', 'external-pr', 'federation', 'outbound-message', 'publish']);
  });
});

describe('requiresSafetyApproval (#2440)', () => {
  it('holds exactly public posts, outbound messages and media publication by default', () => {
    expect([...DEFAULT_ALWAYS_APPROVE_KINDS].sort()).toEqual(['content', 'outbound-message', 'publish']);
    for (const kind of DEFAULT_ALWAYS_APPROVE_KINDS) {
      expect(requiresSafetyApproval(kind)).toBe(true);
    }
  });

  it('does not hold federation, external PRs or reversible work by default', () => {
    for (const kind of ['federation', 'external-pr', REVERSIBLE_SAFETY_KIND]) {
      expect(requiresSafetyApproval(kind), kind).toBe(false);
      expect(requiresSafetyApproval(kind, {}), kind).toBe(false);
    }
  });

  it('is case-insensitive on both the kind and the config list', () => {
    expect(requiresSafetyApproval('CONTENT')).toBe(true);
    expect(requiresSafetyApproval('content', { alwaysApproveKinds: ['CONTENT'] })).toBe(true);
  });

  it('respects a custom alwaysApproveKinds list', () => {
    const config = { alwaysApproveKinds: ['content', 'federation'] };
    expect(requiresSafetyApproval('content', config)).toBe(true);
    expect(requiresSafetyApproval('federation', config)).toBe(true); // operator opted in
    expect(requiresSafetyApproval('publish', config)).toBe(false); // removed from list
  });

  it('returns false when the safety gate is disabled', () => {
    expect(requiresSafetyApproval('content', { enabled: false })).toBe(false);
  });

  it('falls back to defaults for a non-array / missing list', () => {
    expect(requiresSafetyApproval('publish', { alwaysApproveKinds: 'not-an-array' })).toBe(true);
    expect(requiresSafetyApproval('publish', {})).toBe(true);
  });

  it('returns false for an empty/blank kind', () => {
    expect(requiresSafetyApproval('')).toBe(false);
    expect(requiresSafetyApproval(null)).toBe(false);
  });
});
