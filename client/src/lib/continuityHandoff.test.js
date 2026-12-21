import { expect, it } from 'vitest';
import { continuityFields, continuityShotOf } from './continuityHandoff.js';

it("reads a Film handoff's shot from its filing params without adding a continuityShot request field", () => {
  const params = new URLSearchParams({ film: 'work-1', filmDraft: 'draft-1', filmShot: 'front' });
  expect(continuityShotOf(params)).toEqual({ kind: 'film', id: 'work-1', draftId: 'draft-1', shotId: 'front' });
  expect(continuityFields(params)).toEqual({});
  expect(continuityShotOf(new URLSearchParams({ film: 'work-1', filmShot: 'front' }))).toBeNull();
  const mv = new URLSearchParams({ continuityKind: 'music-video', continuityProject: 'mv', continuityShot: 'a' });
  expect(continuityShotOf(mv)).toEqual({ kind: 'music-video', id: 'mv', shotId: 'a' });
});
