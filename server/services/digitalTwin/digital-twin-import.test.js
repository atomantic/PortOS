import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getProviderById } from '../provider/providers.js';
import { buildPrompt } from '../promptService.js';
import { callProviderAI } from './digital-twin-helpers.js';
import { digitalTwinEvents, loadMeta } from './digital-twin-meta.js';
import { createDocument, updateDocument, findExistingDocument } from './digital-twin-documents.js';
import { refreshLocalConfidence, getTwinContext, getGapRecommendations, updateTraits } from './digital-twin-analysis.js';
import { MAX_TWIN_CONTENT_CHARS, MAX_ANALYSIS_INPUT_CHARS } from './digital-twin-constants.js';
import { analyzeAssessment, analyzeImportedData, saveImportAsDocument } from './digital-twin-import.js';

vi.mock('../provider/providers.js', () => ({ getProviderById: vi.fn() }));
vi.mock('../promptService.js', () => ({ buildPrompt: vi.fn() }));
vi.mock('./digital-twin-helpers.js', async original => ({
  ...await original(),
  callProviderAI: vi.fn()
}));
vi.mock('./digital-twin-meta.js', () => ({
  digitalTwinEvents: { emit: vi.fn() },
  loadMeta: vi.fn()
}));
vi.mock('./digital-twin-documents.js', () => ({ createDocument: vi.fn(), updateDocument: vi.fn(), findExistingDocument: vi.fn() }));
vi.mock('./digital-twin-analysis.js', async original => ({
  ...await original(),
  refreshLocalConfidence: vi.fn(),
  getTwinContext: vi.fn(),
  getGapRecommendations: vi.fn(),
  updateTraits: vi.fn()
}));

const twinCtx = (text, extra = {}) => ({ text, truncated: false, chars: text.length, limit: 32_000, ...extra });

const providerId = 'synthetic-provider';
const model = 'synthetic-model';

beforeEach(() => {
  vi.clearAllMocks();
  getProviderById.mockResolvedValue({ id: providerId, enabled: true });
  buildPrompt.mockResolvedValue('Synthetic prompt');
  callProviderAI.mockResolvedValue({ text: '{"insights":{"patterns":["Example pattern"]}}' });
});

describe('analyzeImportedData', () => {
  it('keeps multiline Goodreads reviews in one record and excludes unread books', async () => {
    const csv = [
      'Title,Author,My Rating,Date Read,Bookshelves,My Review',
      '"The ""Synthetic"" Book",Example Author,5,,"fiction,short reads","First paragraph, with commas.',
      'Phantom Title,Phantom Author,5,2025/01/01,,Second paragraph."',
      'Unread Book,Example Author,0,,"to-read",',
      'Another Book,Example Writer,0,2025/01/02,fiction,'
    ].join('\r\n');

    const result = await analyzeImportedData('goodreads', csv, providerId, model);

    expect(result).toMatchObject({ source: 'goodreads', itemCount: 2 });
    const { dataDescription } = buildPrompt.mock.calls[0][1];
    expect(dataDescription).toContain('"The "Synthetic" Book" by Example Author (5/5)');
    expect(dataDescription).toContain('Shelves/genres: fiction, short reads');
    expect(dataDescription).toContain('First paragraph, with commas.\r\nPhantom Title,Phantom Author,5,2025/01/01,,Second paragraph.');
    expect(dataDescription).not.toContain('by Phantom Author');
    expect(dataDescription).not.toContain('to-read');
  });

  it('counts a book on the Goodreads read shelf that has no rating and no date', async () => {
    const csv = [
      'Title,Author,My Rating,Date Read,Bookshelves,Exclusive Shelf',
      'Finished Book,Example Author,0,,,read',
      'Unread Book,Example Writer,0,,to-read,to-read',
    ].join('\n');
    expect(await analyzeImportedData('goodreads', csv, providerId, model)).toMatchObject({ itemCount: 1 });
    expect(buildPrompt.mock.calls[0][1].dataDescription).toContain('Favorite authors: Example Author\n');
  });

  it.each(['Title,My Rating\nSynthetic Book,5', 'Author,My Rating\nExample Author,5'])(
    'rejects a Goodreads header missing title or author',
    async csv => {
      const result = await analyzeImportedData('goodreads', csv, providerId, model);

      expect(result.error).toContain('No books found');
      expect(callProviderAI).not.toHaveBeenCalled();
    }
  );

  it('keeps multiline Letterboxd reviews together and reads the final film without a newline', async () => {
    const csv = [
      'Name,Year,Rating,Watched Date,Tags,Review',
      '"Film, One",2025,4.5,2025-01-01,"rewatch,short","A ""quoted"" review.',
      'Phantom Film,2024,5,Part two."',
      '',
      'Film Two,2024,4,,fiction,"Short review."'
    ].join('\n');

    const result = await analyzeImportedData('letterboxd', csv, providerId, model);

    expect(result).toMatchObject({ source: 'letterboxd', itemCount: 2 });
    const { dataDescription } = buildPrompt.mock.calls[0][1];
    expect(dataDescription).toContain('Top-rated films: "Film, One" (2025) - 4.5/5, "Film Two" (2024) - 4/5');
    expect(dataDescription).toContain('Tags/themes: rewatch, short, fiction');
    expect(dataDescription).toContain('A "quoted" review.\nPhantom Film,2024,5,Part two.');
  });

  it('sends the film titles of a Letterboxd file without high ratings, and only the high ones when there are 20', async () => {
    const describeFilms = async (csv) => {
      await analyzeImportedData('letterboxd', csv, providerId, model);
      return buildPrompt.mock.lastCall[1].dataDescription;
    };
    expect(await describeFilms(['Date,Name,Year', ...Array.from({ length: 25 }, (_, i) => `2025-01-01,Film ${i + 1},2001`)].join('\n')))
      .toMatch(/Other films: "Film 1" \(2001\) - not rated, .*"Film 20" \(2001\) - not rated\n/);
    expect(await describeFilms('Name,Year,Rating\nHigh,2001,4.5\nLow,2002,2.5\nNo Year,,'))
      .toContain('Top-rated films: "High" (2001) - 4.5/5\nOther films: "Low" (2002) - 2.5/5, "No Year" - not rated\n');
    expect(await describeFilms(['Name,Year,Rating', ...Array.from({ length: 20 }, () => 'High,2001,5'), 'Low,2002,2'].join('\n')))
      .not.toContain('Low');
  });

  it('aggregates both Spotify field formats by artist and track', async () => {
    const streams = [
      { artistName: 'First Artist', trackName: 'First Track', msPlayed: 1200000 },
      { master_metadata_album_artist_name: 'First Artist', master_metadata_track_name: 'First Track', ms_played: 2400000 },
      { artistName: 'Second Artist', trackName: 'Second Track', msPlayed: 180000 }
    ];

    const result = await analyzeImportedData('spotify', JSON.stringify({ streams }), providerId, model);

    expect(result).toMatchObject({ source: 'spotify', itemCount: 3 });
    const { dataDescription } = buildPrompt.mock.calls[0][1];
    expect(dataDescription).toContain('Listening History (3 plays, 1 hours tracked)');
    expect(dataDescription).toContain('Top artists: First Artist (60 min), Second Artist (3 min)');
    expect(dataDescription).toContain('Top tracks: "First Track" by First Artist, "Second Track" by Second Artist');
  });

  it('counts every Spotify play and hour, also past the top 50 artists (#26669)', async () => {
    const streams = Array.from({ length: 120 }, (_, i) => (
      { artistName: `Artist ${i % 60}`, trackName: `Track ${i % 60}`, msPlayed: 1800000 }
    ));

    const result = await analyzeImportedData('spotify', JSON.stringify(streams), providerId, model);

    expect(result.itemCount).toBe(120);
    const { dataDescription, itemCount } = buildPrompt.mock.calls[0][1];
    expect(itemCount).toBe(120);
    expect(dataDescription).toContain('Listening History (120 plays, 60 hours tracked)');
    expect(dataDescription.match(/\(60 min\)/g)).toHaveLength(15);
  });

  it('summarizes recurring iCal events, including folded summaries and categories', async () => {
    const ics = [
      'BEGIN:VCALENDAR',
      'BEGIN:VEVENT',
      'SUMMARY:Project',
      '  sync',
      'CATEGORIES:Planning,Internal',
      'DTSTART:20250101T120000',
      'RRULE:FREQ=WEEKLY',
      'END:VEVENT',
      'BEGIN:VEVENT',
      'SUMMARY:Lunch with Example Friend',
      'DTSTART:20250101T130000',
      'END:VEVENT',
      'END:VCALENDAR'
    ].join('\r\n');

    const result = await analyzeImportedData('ical', ics, providerId, model);

    expect(result).toMatchObject({ source: 'ical', itemCount: 2 });
    const { dataDescription } = buildPrompt.mock.calls[0][1];
    expect(dataDescription).toContain('Calendar Analysis (2 events, 1 recurring)');
    expect(dataDescription).toContain('Event types: work: 1, social: 1');
    expect(dataDescription).toContain('Categories: Planning, Internal');
    expect(dataDescription).toContain('Recurring commitments: Project sync (weekly, Wednesday)');
  });

  it('gives the hours per kind of event, and how often and how long each recurring one is (#26794)', async () => {
    const event = (...lines) => ['BEGIN:VEVENT', ...lines, 'END:VEVENT'];
    const ics = [
      ...event('SUMMARY:Team meeting', 'DTSTART;TZID=Europe/Berlin:20250106T090000', 'DTEND;TZID=Europe/Berlin:20250106T100000', 'RRULE:FREQ=WEEKLY;BYDAY=MO'),
      ...event('SUMMARY:Planning call', 'DTSTART:20250103T090000Z', 'DTEND:20250103T093000Z', 'RRULE:FREQ=MONTHLY;BYDAY=-1FR'),
      ...event('SUMMARY:Yoga', 'DTSTART:20250107T180000', 'DTEND:20250107T191500', 'RRULE:FREQ=WEEKLY;INTERVAL=2;BYDAY=TU,', ' TH'),
      ...event('SUMMARY:Birthday', 'DTSTART;VALUE=DATE:20250201', 'DTEND;VALUE=DATE:20250202', 'RRULE:FREQ=YEARLY'),
    ].join('\r\n');
    await analyzeImportedData('ical', ics, providerId, model);
    const { dataDescription } = buildPrompt.mock.calls[0][1];
    expect(dataDescription).toMatch(/Hours per type, without all-day events and with a recurring event counted once: work: 1\.5 h, fitness: 1\.25 h\n/);
    expect(dataDescription).toContain('Recurring commitments: Team meeting (weekly, Monday, 1 h); Planning call (monthly, last Friday, 0.5 h); '
      + 'Yoga (every 2 weeks, Tuesday and Thursday, 1.25 h); Birthday (yearly)');
  });

  it('fills the book list with others when few books have 4 or 5 stars (#26794)', async () => {
    const describeBooks = async (rows) => {
      await analyzeImportedData('goodreads', ['Title,Author,My Rating,Exclusive Shelf', ...rows].join('\n'), providerId, model);
      return buildPrompt.mock.lastCall[1].dataDescription;
    };
    expect(await describeBooks(Array.from({ length: 25 }, (_, i) => `Book ${i + 1},Ann,0,read`)))
      .toMatch(/Other books: "Book 1" by Ann \(not rated\), .*"Book 20" by Ann \(not rated\)\n/);
    expect(await describeBooks(['High,Ann,5,read', 'Low,Bo,2,read'])).toContain('Top-rated books: "High" by Ann (5/5)\nOther books: "Low" by Bo (2/5)\n');
    expect(await describeBooks([...Array.from({ length: 20 }, () => 'High,Ann,5,read'), 'Low,Bo,2,read'])).not.toContain('Low');
  });

  it('keeps the title of a document that a save replaces (#26794)', async () => {
    loadMeta.mockResolvedValueOnce({ documents: [{ id: 'd1', filename: 'A.md', title: 'My own title' }] });
    findExistingDocument.mockResolvedValueOnce({ filename: 'A.md', title: 'My own title' });
    await saveImportAsDocument('goodreads', { filename: 'A.md', title: 'Model title', content: '# New' });
    expect(updateDocument).toHaveBeenLastCalledWith('d1', { content: '# New' });
  });
});

describe('reading the import analysis reply', () => {
  const books = 'Title,Author,My Rating\nExample Book,Example Author,5';
  const run = () => analyzeImportedData('goodreads', books, providerId, model);

  it.each([
    ['plain prose', { text: 'You seem to like long books.' }],
    ['an empty reply', { text: '' }],
    ['a top-level array', { text: '[{"insights":{"patterns":["Long books"]}}]' }],
    ['an object with nothing in it', { text: '{"insights":{},"suggestedDocuments":[],"rawSummary":""}' }],
    ['only empty lists and blank text', { text: '{"insights":{"patterns":[],"preferences":[""]},"suggestedDocuments":[{"filename":"A.md","content":" "}],"rawSummary":" "}' }],
  ])('is an error for %s', async (_name, reply) => {
    callProviderAI.mockResolvedValue(reply);
    expect(await run()).toEqual({ error: expect.stringMatching(/could not be read/) });
  });

  const doc = { filename: 'A.md', title: 'A', category: 'entertainment', content: '# A' };
  const readReply = async (reply) => {
    callProviderAI.mockResolvedValue({ text: JSON.stringify(reply) });
    return run();
  };

  it.each(['patterns', 'preferences', 'values', 'interests'])('keeps only the text in %s', async (key) => {
    const nested = key === 'values' || key === 'interests';
    const wrap = (value) => (nested ? { personalityInferences: { [key]: value } } : { [key]: value });
    const read = (result) => (nested ? result.insights.personalityInferences?.[key] : result.insights[key]) ?? [];

    const mixed = await readReply({ insights: wrap(['Long books', { [key]: 'x', evidence: 'y' }, ' ', 3]), suggestedDocuments: [doc] });
    expect(read(mixed)).toEqual(['Long books']);
    expect(mixed.suggestedDocuments).toEqual([doc]);

    const text = await readReply({ insights: wrap('Long books'), suggestedDocuments: [doc] });
    expect(read(text)).toEqual([]);
    expect(text.suggestedDocuments).toEqual([doc]);
  });

  it('keeps only the Big Five traits scored from 0 to 1', async () => {
    const result = await readReply({ insights: { personalityInferences: { bigFive: { O: 0, C: 1, E: 'high', A: 1.5, N: -0.1, X: 0.5 } } } });
    expect(result.insights.personalityInferences.bigFive).toEqual({ O: 0, C: 1 });
  });

  it('is an error when no entry is usable', async () => {
    const result = await readReply({ insights: { patterns: [{ pattern: 'x' }], values: 'x', personalityInferences: { bigFive: { O: 'high' } } } });
    expect(result).toEqual({ error: expect.stringMatching(/could not be read/) });
  });

  it('drops a document label that is not text', async () => {
    const result = await readReply({ suggestedDocuments: [{ ...doc, title: { text: 'A' }, category: ['x'] }] });
    expect(result.suggestedDocuments).toEqual([{ filename: 'A.md', content: '# A' }]);
  });

  it('answers with the error of a failed call', async () => {
    callProviderAI.mockResolvedValue({ error: 'Provider timeout' });
    expect(await run()).toEqual({ error: 'Provider timeout' });
  });

  it('never passes on a suggestion list that is not a list', async () => {
    callProviderAI.mockResolvedValue({ text: '{"suggestedDocuments":{"filename":"A.md"},"rawSummary":"Likes long books."}' });
    expect(await run()).toMatchObject({ insights: {}, suggestedDocuments: [], rawSummary: 'Likes long books.' });
  });
});

describe('model-suggested document categories', () => {
  beforeEach(() => {
    loadMeta.mockResolvedValue({ documents: [], confidence: { overall: 0.4 } });
    createDocument.mockImplementation(async data => data);
  });

  it.each([
    ['literature', 'enrichment'],
    [undefined, 'enrichment'],
    ['creative', 'creative'],
    ['behavioral', 'enrichment'],
  ])('saves an import document with category %s as %s', async (category, expected) => {
    await saveImportAsDocument('goodreads', { filename: 'A.md', title: 'Example', category, content: '# A' });
    expect(createDocument.mock.calls[0][0].category).toBe(expected);
  });

  it.each([
    [undefined, 'A'],
    ['x'.repeat(201), 'x'.repeat(200)],
  ])('gives an import document a title the metadata accepts', async (title, expected) => {
    await saveImportAsDocument('goodreads', { filename: 'A.md', title, content: '# A' });
    expect(createDocument.mock.calls[0][0].title).toBe(expected);
  });

  it('saves assessment documents under a known category only', async () => {
    getTwinContext.mockResolvedValue(twinCtx(''));
    callProviderAI.mockResolvedValue({ text: JSON.stringify({ suggestedDocuments: [
      { filename: 'unknown.md', category: 'literature', content: '# A' },
      { filename: 'missing.md', content: '# B' },
      { filename: 'known.md', category: 'social', content: '# C' },
      { filename: 'tests.md', category: 'behavioral', content: '# D' },
    ] }) });
    refreshLocalConfidence.mockResolvedValue({ confidence: { overall: 0.4 } });
    getGapRecommendations.mockResolvedValue([]);

    await analyzeAssessment('Synthetic assessment', { providerId, model });

    expect(createDocument.mock.calls.map(([data]) => data.category)).toEqual(['enrichment', 'enrichment', 'social', 'enrichment']);
  });
});

describe('analyzeAssessment', () => {
  it('records invalid suggestions and save failures while applying the rest of the assessment', async () => {
    const traitsUpdated = { bigFive: { O: 0.7 } };
    const document = filename => ({ filename, content: '# Synthetic assessment' });
    const gaps = [{ dimension: 'extraversion', confidence: 0.2 }];
    const documents = [{ id: 'existing-id', filename: 'existing.md' }];
    loadMeta.mockResolvedValue({ documents, confidence: { overall: 0.2 } });
    getTwinContext.mockResolvedValue(twinCtx(''));
    callProviderAI.mockResolvedValue({ text: JSON.stringify({
      ...traitsUpdated,
      suggestedDocuments: [
        document('first.md'),
        document('../outside.md'),
        document(42),
        { filename: 'empty.md', content: '' },
        document('failed.md'),
        document('existing.md'),
        document('last.md')
      ]
    }) });
    createDocument.mockImplementation(async data => {
      if (data.filename === 'failed.md') throw new Error('Synthetic write error');
      if (data.filename === 'existing.md') throw Object.assign(new Error('exists'), { code: 'CONFLICT' });
      return data;
    });
    findExistingDocument.mockResolvedValue({ filename: 'existing.md', title: 'Kept title' });
    refreshLocalConfidence.mockResolvedValue({ confidence: { overall: 0.6 } });
    getGapRecommendations.mockResolvedValue(gaps);

    const { analysisResult, gaps: returnedGaps } = await analyzeAssessment('Synthetic assessment', { providerId, model });

    expect(updateTraits).toHaveBeenCalledWith(traitsUpdated);
    expect(createDocument.mock.calls.map(([data]) => data.filename)).toEqual(['first.md', 'failed.md', 'existing.md', 'last.md']);
    expect(updateDocument).not.toHaveBeenCalled();
    expect(analysisResult.suggestedDocuments).toEqual([
      { filename: 'existing.md', title: 'Kept title', category: 'enrichment', content: '# Synthetic assessment', replaces: true }
    ]);
    expect(analysisResult).toMatchObject({
      traitsUpdated,
      documentsCreated: ['first.md', 'last.md'],
      documentsSkipped: [
        { filename: '../outside.md', reason: 'invalid_filename' },
        { filename: null, reason: 'invalid_filename' },
        { filename: 'empty.md', reason: 'invalid_content' },
        { filename: 'failed.md', reason: 'save_failed' }
      ],
      confidenceDelta: { before: 0.2, after: 0.6 }
    });
    expect(refreshLocalConfidence).toHaveBeenCalledTimes(1);
    expect(getGapRecommendations).toHaveBeenCalledAfter(refreshLocalConfidence);
    expect(returnedGaps).toEqual(gaps);
    expect(digitalTwinEvents.emit).toHaveBeenCalledWith('interview:analyzed', { analysisResult });
  });

  it.each([
    ['the labels the prompt asks for', ['stress response', 'humor'], ['stress response', 'humor']],
    ['other shapes in the list', [{ name: 'stress response', traits: [] }, null, ' ', 'humor'], ['humor']],
    ['null', null, []],
    ['an object', { name: 'stress response' }, []],
    ['no field', undefined, []],
  ])('returns new dimensions as labels for %s', async (_name, newDimensions, expected) => {
    loadMeta.mockResolvedValue({ documents: [], confidence: { overall: 0.4 } });
    getTwinContext.mockResolvedValue(twinCtx(''));
    callProviderAI.mockResolvedValue({ text: JSON.stringify({ newDimensions, summary: 'Example summary.' }) });
    refreshLocalConfidence.mockResolvedValue({ confidence: { overall: 0.4 } });
    getGapRecommendations.mockResolvedValue([]);

    const { analysisResult } = await analyzeAssessment('Synthetic assessment', { providerId, model });
    expect(analysisResult.newDimensions).toEqual(expected);
  });

  it.each([
    ['percentages', { bigFive: { O: 72 } }],
    ['scores one level too deep', { traits: { bigFive: { O: 0.7 } } }],
    ['empty fields', { suggestedDocuments: [], newDimensions: [' '], summary: ' ' }],
  ])('is an error for a reply with nothing usable: %s (#26618)', async (_name, reply) => {
    loadMeta.mockResolvedValue({ documents: [], confidence: { overall: 0.4 } });
    getTwinContext.mockResolvedValue(twinCtx(''));
    callProviderAI.mockResolvedValue({ text: JSON.stringify(reply) });

    expect(await analyzeAssessment('Synthetic assessment', { providerId, model })).toEqual({ error: expect.stringContaining('could not be read') });
    expect(updateTraits).not.toHaveBeenCalled();
    expect(createDocument).not.toHaveBeenCalled();
    expect(digitalTwinEvents.emit).not.toHaveBeenCalled();
  });

  it('refuses an over-limit assessment before any provider call instead of trimming it', async () => {
    loadMeta.mockResolvedValue({ documents: [], confidence: { overall: 0.4 } });
    getTwinContext.mockResolvedValue(twinCtx('Bounded twin context'));
    await expect(analyzeAssessment('x'.repeat(MAX_ANALYSIS_INPUT_CHARS + 1), { providerId, model }))
      .rejects.toThrow(`${MAX_ANALYSIS_INPUT_CHARS + 1} characters, over the ${MAX_ANALYSIS_INPUT_CHARS}-character`);
    expect(buildPrompt).not.toHaveBeenCalled();
    expect(callProviderAI).not.toHaveBeenCalled();
  });

  it('bounds twinContent and sends an at-limit pastedContent in full', async () => {
    loadMeta.mockResolvedValue({ documents: [], confidence: { overall: 0.4 } });
    getTwinContext.mockResolvedValue(twinCtx('Bounded twin context', { truncated: true, limit: 20 }));
    callProviderAI.mockResolvedValue({ text: JSON.stringify({ summary: 'Bounded analysis.' }) });
    refreshLocalConfidence.mockResolvedValue({ confidence: { overall: 0.5 } });
    getGapRecommendations.mockResolvedValue([]);

    const atLimit = 'x'.repeat(MAX_ANALYSIS_INPUT_CHARS);

    const { analysisResult } = await analyzeAssessment(atLimit, { providerId, model });
    expect(analysisResult.context).toEqual({ truncated: true, chars: 20, limit: 20 });

    expect(getTwinContext).toHaveBeenCalledWith({ maxChars: MAX_TWIN_CONTENT_CHARS });
    const [, promptVars] = buildPrompt.mock.calls[0];
    expect(promptVars.pastedContent).toBe(atLimit);
  });
});
