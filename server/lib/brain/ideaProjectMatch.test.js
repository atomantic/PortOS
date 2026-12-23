import { describe, it, expect } from 'vitest';
import { matchIdeasToProjects } from './ideaProjectMatch.js';

const idea = (fields) => ({ id: 'i', title: 'Untitled', createdAt: '2026-01-01', ...fields });
const project = (name, ...texts) => ({ name, texts, createdAt: '2026-02-01' });
const match = (fields, made) => matchIdeasToProjects([idea(fields)], [made])[0];

describe('matchIdeasToProjects', () => {
  it('matches a line of the idea found in the lyrics, and quotes it as the idea has it', () => {
    const found = match({ notes: 'Chorus: The lighthouse counts every ship,\nthen sleeps.' }, project('Harbor', 'la la\nthe lighthouse counts every ship then sleeps\nla la'));
    expect(found).toMatchObject({ ideaId: 'i', name: null, quote: 'The lighthouse counts every ship, then sleeps' });
  });

  it('ignores apostrophe style, case and punctuation', () => {
    expect(match({ oneLiner: 'Don’t wake the glass city, not yet' }, project('Song', "DON'T WAKE THE GLASS CITY"))).toBeTruthy();
  });

  it('does not match on common wording that says nothing about the subject', () => {
    expect(match({ notes: 'It happens in the middle of the night, when I want to be with you.' },
      project('Other', 'She came in the middle of the night and said I want to be with you'))).toBeUndefined();
  });

  it('matches by name on most of the title, never on a single shared word', () => {
    expect(match({ title: 'The Glass, City Lights' }, project('Glass City'))).toMatchObject({ name: { same: false, words: ['Glass', 'City'] }, quote: '' });
    expect(match({ title: 'Thoughts' }, project('Thoughts on a Train'))).toBeUndefined();
    expect(match({ title: 'Thoughts' }, project('Thoughts!'))).toMatchObject({ name: { same: true } });
  });

  it.each([
    ['Untitled idea', 'Untitled idea'],
    ['New song', 'New Song'],
    ['Music video idea', 'Music Video 3'],
    ['Song about my music video', 'My first music video, a love song'],
  ])('does not take "%s" for "%s": the shared words only say what kind of thing it is', (title, name) => {
    expect(match({ title }, project(name))).toBeUndefined();
  });

  it('never matches a project older than the idea', () => {
    expect(match({ title: 'Glass City', createdAt: '2026-03-01' }, project('Glass City'))).toBeUndefined();
  });
});
