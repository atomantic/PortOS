import { beforeEach, describe, expect, it, vi } from 'vitest';

const stores = vi.hoisted(() => ({
  getProjectRecord: vi.fn(), getRecord: vi.fn(), getStorySession: vi.fn(), getWork: vi.fn(), readDraftFile: vi.fn(),
}));
vi.mock('./codeAnimation/projectStore.js', () => ({ getProjectRecord: stores.getProjectRecord }));
vi.mock('./sprites/records.js', () => ({ getRecord: stores.getRecord }));
vi.mock('./storyBuilder/crud.js', () => ({ getStorySession: stores.getStorySession }));
vi.mock('./writersRoom/workManifest.js', () => ({ getWork: stores.getWork, readDraftFile: stores.readDraftFile }));

const { describeCreativeKeys } = await import('./creativeAnnotationSubjects.js');
const { contentHash } = await import('./writersRoom/textIndex.js');

beforeEach(() => {
  vi.clearAllMocks();
  stores.getProjectRecord.mockImplementation(async (id) => (id === 'p-film' ? { id, kind: 'film', title: 'Lantern walk', manifest: { title: 'Lantern walk' } } : null));
  stores.getRecord.mockResolvedValue({ id: 'robot', name: 'Robot', kind: 'character', spec: { appearance: 'brass plates', height: 3 } });
  stores.getStorySession.mockImplementation(async (id) => {
    if (id === 'stb-gone') throw Object.assign(new Error('gone'), { code: 'STORY_BUILDER_NOT_FOUND' });
    return { id, title: 'Tide clock', seedIdea: 'A clock that runs on tides', currentStep: 'plotArc' };
  });
  stores.getWork.mockResolvedValue({ id: 'wr-work-1', title: 'Harbor', drafts: [{ id: 'wr-draft-a', label: 'Draft 2' }] });
  stores.readDraftFile.mockResolvedValue('The fog came in early.');
});

describe('describeCreativeKeys', () => {
  it('reads productions, sprites, stories and drafts from their own stores', async () => {
    const described = await describeCreativeKeys([
      'code-animation-production:p-film', 'sprite:robot', 'story-session:stb-1', 'writers-room-draft:wr-work-1~wr-draft-a', 'image:skip.png',
    ]);
    expect(Object.fromEntries(described)).toEqual({
      'code-animation-production:p-film': { domain: 'video', subject: 'Lantern walk. Film', link: '/code-animation/production/films/p-film/shots' },
      'sprite:robot': { domain: 'image', subject: 'Robot. character. brass plates', link: '/sprites/robot' },
      'story-session:stb-1': { domain: 'text', subject: 'Tide clock. A clock that runs on tides', link: '/story-builder/stb-1/plotArc' },
      'writers-room-draft:wr-work-1~wr-draft-a': { domain: 'text', subject: 'Harbor. Draft 2. The fog came in early.', link: '/writers-room/works/wr-work-1' },
    });
  });

  it('gives a removed item no subject, and a failed store no subjects for its kind only', async () => {
    stores.getRecord.mockRejectedValue(new Error('db down'));
    const described = await describeCreativeKeys(['story-session:stb-gone', 'code-animation-production:p-old', 'sprite:robot', 'writers-room-draft:wr-work-1~wr-draft-x']);
    expect(described.get('story-session:stb-gone')).toEqual({ domain: 'text', subject: '', link: null });
    expect(described.get('code-animation-production:p-old')).toEqual({ domain: 'video', subject: '', link: null });
    expect(described.get('sprite:robot')).toEqual({ domain: 'image', subject: '', link: null, unread: true });
    expect(described.get('writers-room-draft:wr-work-1~wr-draft-x').subject).toBe('');
  });

  it('holds a draft whose synced text has not arrived as unread, then describes it once it has', async () => {
    const text = 'The tide turned at dawn.';
    stores.getWork.mockResolvedValue({ id: 'wr-work-1', title: 'Harbor', drafts: [{ id: 'wr-draft-a', label: 'Draft 3', contentHash: contentHash(text) }] });
    const key = 'writers-room-draft:wr-work-1~wr-draft-a';
    // The manifest arrived first; the body on disk is still the older text.
    stores.readDraftFile.mockResolvedValue('The fog came in early.');
    expect((await describeCreativeKeys([key])).get(key)).toEqual({ domain: 'text', subject: '', link: null, unread: true });
    stores.readDraftFile.mockResolvedValue('');
    expect((await describeCreativeKeys([key])).get(key)).toMatchObject({ subject: '', unread: true });
    stores.readDraftFile.mockResolvedValue(text);
    expect((await describeCreativeKeys([key])).get(key)).toEqual({
      domain: 'text', subject: 'Harbor. Draft 3. The tide turned at dawn.', link: '/writers-room/works/wr-work-1',
    });
  });
});
