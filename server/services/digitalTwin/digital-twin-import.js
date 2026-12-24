import { getActiveProvider, getProviderById } from '../provider/providers.js';
import { buildPrompt } from '../promptService.js';
import { safeJSONParse } from '../../lib/fileUtils.js';
import { extractJson } from '../../lib/jsonExtract.js';
import { isPlainObject } from '../../lib/objects.js';
import { assertContentFitsWindow } from '../../lib/contextBudget.js';
import { callProviderAI, now, UNREADABLE_REPLY } from './digital-twin-helpers.js';
import { MAX_TWIN_CONTENT_CHARS, MAX_ANALYSIS_INPUT_CHARS } from './digital-twin-constants.js';
import { digitalTwinEvents, loadMeta } from './digital-twin-meta.js';
import { createDocument, updateDocument, findExistingDocument } from './digital-twin-documents.js';
import {
  getTwinContext,
  updateTraits,
  mergeTraits,
  refreshLocalConfidence,
  getGapRecommendations,
  parseTraitsResponse
} from './digital-twin-analysis.js';
import { documentCategoryEnum, documentFilenameSchema } from '../../lib/digitalTwinSchemas.js';

/**
 * Parse Goodreads CSV export
 * CSV columns: Book Id, Title, Author, Author l-f, Additional Authors, ISBN, ISBN13,
 * My Rating, Average Rating, Publisher, Binding, Number of Pages, Year Published,
 * Original Publication Year, Date Read, Date Added, Bookshelves, Bookshelves with positions,
 * Exclusive Shelf, My Review, Spoiler, Private Notes, Read Count, Owned Copies
 */
function parseGoodreadsCSV(csvData) {
  const [header = [], ...records] = parseCSVRecords(csvData);
  const titleIdx = header.findIndex(h => h.toLowerCase() === 'title');
  const authorIdx = header.findIndex(h => h.toLowerCase() === 'author');
  if (titleIdx < 0 || authorIdx < 0) return [];
  const ratingIdx = header.findIndex(h => h.toLowerCase() === 'my rating');
  const dateReadIdx = header.findIndex(h => h.toLowerCase() === 'date read');
  const readShelfIdx = header.findIndex(h => h.toLowerCase() === 'exclusive shelf');
  const shelvesIdx = header.findIndex(h => h.toLowerCase() === 'bookshelves');
  const reviewIdx = header.findIndex(h => h.toLowerCase() === 'my review');

  const books = [];
  for (const cols of records) {
    const rating = ratingIdx >= 0 ? parseInt(cols[ratingIdx], 10) : 0;
    // Only books that were actually read: on the "read" shelf, rated, or with a read date.
    if (cols[readShelfIdx] === 'read' || rating > 0 || (dateReadIdx >= 0 && cols[dateReadIdx])) {
      books.push({
        title: cols[titleIdx] || '',
        author: cols[authorIdx] || '',
        rating: rating || undefined,
        dateRead: dateReadIdx >= 0 ? cols[dateReadIdx] : undefined,
        shelves: shelvesIdx >= 0 && cols[shelvesIdx] ? cols[shelvesIdx].split(',').map(s => s.trim()) : [],
        review: reviewIdx >= 0 ? cols[reviewIdx] : undefined
      });
    }
  }

  return books;
}

/**
 * Parse CSV records while retaining line breaks inside quoted fields.
 */
function parseCSVRecords(csvData) {
  const records = [];
  let record = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < csvData.length; i++) {
    const char = csvData[i];
    if (char === '"') {
      if (inQuotes && csvData[i + 1] === '"') {
        field += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
      continue;
    }
    if (inQuotes || (char !== ',' && char !== '\n' && char !== '\r')) {
      field += char;
      continue;
    }

    record.push(field.trim());
    field = '';
    if (char !== ',') {
      if (char === '\r' && csvData[i + 1] === '\n') i++;
      if (record.length > 1 || record[0]) records.push(record);
      record = [];
    }
  }

  if (!inQuotes && (record.length || field.trim())) {
    record.push(field.trim());
    records.push(record);
  }
  return records;
}

/**
 * Parse Spotify extended streaming history JSON
 * Spotify exports: endTime, artistName, trackName, msPlayed
 */
function parseSpotifyJSON(jsonData) {
  const data = safeJSONParse(jsonData, null, { logError: true, context: 'Spotify JSON import' });
  if (!data) return [];

  // Handle both array format and object with streams array
  const streams = Array.isArray(data) ? data : (data.streams || data);
  if (!Array.isArray(streams)) return [];

  // Aggregate by artist
  const artistCounts = new Map();
  const trackCounts = new Map();
  let playCount = 0;
  let msTotal = 0;

  for (const entry of streams) {
    const artist = entry.artistName || entry.master_metadata_album_artist_name;
    const track = entry.trackName || entry.master_metadata_track_name;
    const msPlayed = entry.msPlayed || entry.ms_played || 0;

    if (artist) {
      playCount++;
      msTotal += msPlayed;
      const existing = artistCounts.get(artist) || { playCount: 0, msPlayed: 0 };
      artistCounts.set(artist, {
        playCount: existing.playCount + 1,
        msPlayed: existing.msPlayed + msPlayed
      });
    }

    if (track && artist) {
      const key = `${track}|||${artist}`;
      const existing = trackCounts.get(key) || { playCount: 0, msPlayed: 0 };
      trackCounts.set(key, {
        trackName: track,
        artistName: artist,
        playCount: existing.playCount + 1,
        msPlayed: existing.msPlayed + msPlayed
      });
    }
  }

  // Return top artists and tracks
  const topArtists = Array.from(artistCounts.entries())
    .map(([name, data]) => ({ artistName: name, ...data }))
    .sort((a, b) => b.msPlayed - a.msPlayed)
    .slice(0, 50);

  const topTracks = Array.from(trackCounts.values())
    .sort((a, b) => b.playCount - a.playCount)
    .slice(0, 50);

  return { artists: topArtists, tracks: topTracks, playCount, msPlayed: msTotal };
}

/**
 * Parse Letterboxd CSV export
 */
function parseLetterboxdCSV(csvData) {
  const [header = [], ...records] = parseCSVRecords(csvData);
  const nameIdx = header.findIndex(h => h.toLowerCase().includes('name') || h.toLowerCase() === 'title');
  const yearIdx = header.findIndex(h => h.toLowerCase() === 'year');
  const ratingIdx = header.findIndex(h => h.toLowerCase() === 'rating');
  const dateIdx = header.findIndex(h => h.toLowerCase().includes('watched'));
  const reviewIdx = header.findIndex(h => h.toLowerCase() === 'review');
  const tagsIdx = header.findIndex(h => h.toLowerCase() === 'tags');

  const films = [];
  for (const cols of records) {
    films.push({
      title: cols[nameIdx] || cols[0] || '',
      year: yearIdx >= 0 && cols[yearIdx] ? parseInt(cols[yearIdx], 10) : undefined,
      rating: ratingIdx >= 0 && cols[ratingIdx] ? parseFloat(cols[ratingIdx]) : undefined,
      watchedDate: dateIdx >= 0 ? cols[dateIdx] : undefined,
      review: reviewIdx >= 0 ? cols[reviewIdx] : undefined,
      tags: tagsIdx >= 0 && cols[tagsIdx] ? cols[tagsIdx].split(',').map(t => t.trim()) : []
    });
  }

  return films.filter(f => f.title);
}

/**
 * Parse iCal/ICS calendar file
 */
function parseICalData(icsData) {
  const events = [];
  // A line longer than 75 characters continues on the next one, behind a space.
  const eventBlocks = icsData.replace(/\r?\n[ \t]/g, '').split('BEGIN:VEVENT');

  for (let i = 1; i < eventBlocks.length; i++) {
    const block = eventBlocks[i].split('END:VEVENT')[0];
    const event = {};

    const summaryMatch = block.match(/SUMMARY[^:]*:(.+?)(?:\r?\n(?![^\r\n])|\r?\n[A-Z])/s);
    if (summaryMatch) event.summary = summaryMatch[1].trim();

    const startMatch = block.match(/DTSTART[^:]*:(\d{8}T?\d{0,6})/);
    if (startMatch) event.start = startMatch[1];

    const endMatch = block.match(/DTEND[^:]*:(\d{8}T?\d{0,6})/);
    if (endMatch) event.end = endMatch[1];

    const rule = block.match(/^RRULE:(.+)/m)?.[1];
    event.recurring = Boolean(rule);
    if (rule) event.repeats = describeRepeat(rule, event.start);

    const categoriesMatch = block.match(/CATEGORIES[^:]*:(.+?)(?:\r?\n[A-Z])/s);
    if (categoriesMatch) {
      event.categories = categoriesMatch[1].split(',').map(c => c.trim());
    }

    if (event.summary) {
      events.push(event);
    }
  }

  return events;
}

const ICAL_DAYS = { SU: 'Sunday', MO: 'Monday', TU: 'Tuesday', WE: 'Wednesday', TH: 'Thursday', FR: 'Friday', SA: 'Saturday' };
const ICAL_PERIODS = { DAILY: ['daily', 'days'], WEEKLY: ['weekly', 'weeks'], MONTHLY: ['monthly', 'months'], YEARLY: ['yearly', 'years'] };
const DAY_POSITIONS = { 1: 'first ', 2: 'second ', 3: 'third ', 4: 'fourth ', 5: 'fifth ', '-1': 'last ' };

/** The time of an iCal date as it reads on the clock, or NaN for an all-day or missing one. */
function icalTime(value) {
  const [, y, mo, d, h, mi] = value?.match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})/)?.map(Number) ?? [];
  return Date.UTC(y, mo - 1, d, h, mi);
}

/** A repeat rule in words, such as "weekly, Monday" or "every 2 weeks, Monday and Friday". */
function describeRepeat(rule, start) {
  const fields = Object.fromEntries(rule.trim().split(';').map(part => part.split('=')));
  const [name, unit] = ICAL_PERIODS[fields.FREQ] ?? ['repeating'];
  const days = (fields.BYDAY ?? '').split(',').map(day => {
    const [, position, code] = day.match(/^([+-]?\d+)?([A-Z]{2})$/) ?? [];
    return code && `${DAY_POSITIONS[Number(position)] ?? ''}${ICAL_DAYS[code]}`;
  }).filter(Boolean);
  const startsAt = icalTime(start);
  if (days.length === 0 && fields.FREQ === 'WEEKLY' && Number.isFinite(startsAt)) {
    days.push(Object.values(ICAL_DAYS)[new Date(startsAt).getUTCDay()]);
  }
  return [fields.INTERVAL > 1 && unit ? `every ${fields.INTERVAL} ${unit}` : name, days.join(' and ')].filter(Boolean).join(', ');
}

/** How long an event with a start and an end time takes, in hours; 0 for an all-day one. */
const eventHours = ({ start, end }) => Math.max(0, (icalTime(end) - icalTime(start)) / 3_600_000) || 0;
const hoursText = (hours) => `${Math.round(hours * 100) / 100} h`;

/**
 * Categorize calendar event by its summary
 */
function categorizeEvent(summary) {
  const lower = (summary || '').toLowerCase();
  if (lower.includes('meeting') || lower.includes('call') || lower.includes('sync')) return 'work';
  if (lower.includes('gym') || lower.includes('workout') || lower.includes('run') || lower.includes('yoga')) return 'fitness';
  if (lower.includes('doctor') || lower.includes('dentist') || lower.includes('appointment')) return 'health';
  if (lower.includes('dinner') || lower.includes('lunch') || lower.includes('coffee')) return 'social';
  if (lower.includes('class') || lower.includes('lesson') || lower.includes('course')) return 'learning';
  if (lower.includes('travel') || lower.includes('flight') || lower.includes('trip')) return 'travel';
  return 'other';
}

/**
 * Build fallback prompt for import analysis
 */
function buildImportAnalyzerPrompt(source, dataDescription) {
  const sourceLabels = {
    goodreads: 'reading history',
    spotify: 'music listening history',
    letterboxd: 'film watching history',
    ical: 'calendar/schedule patterns'
  };

  return `Analyze this ${sourceLabels[source] || source} data to understand the person's personality, values, and interests.

## Data
${dataDescription}

## Analysis Instructions
Based on this data, infer:

1. **Personality Traits (Big Five)**: What does their ${sourceLabels[source]} suggest about their Openness, Conscientiousness, Extraversion, Agreeableness, and Neuroticism? Provide estimates from 0.0 to 1.0.

2. **Values**: What values seem important to this person based on their choices?

3. **Interests & Themes**: What topics, genres, or themes do they gravitate toward?

4. **Patterns**: Any notable patterns in their behavior (e.g., variety vs. consistency, niche vs. mainstream)?

5. **Suggested Document Content**: Write a short markdown document summarizing key insights about their ${sourceLabels[source]} preferences.

## Output Format
Respond with JSON only:

\`\`\`json
{
  "insights": {
    "patterns": ["pattern 1", "pattern 2"],
    "preferences": ["preference 1", "preference 2"],
    "personalityInferences": {
      "bigFive": { "O": 0.7, "C": 0.6, "E": 0.5, "A": 0.6, "N": 0.4 },
      "values": ["value1", "value2"],
      "interests": ["interest1", "interest2"]
    }
  },
  "suggestedDocuments": [
    {
      "filename": "READING_PROFILE.md",
      "title": "Reading Profile",
      "category": "entertainment",
      "content": "# Reading Profile\\n\\nMarkdown content here..."
    }
  ],
  "rawSummary": "2-3 sentence summary of what this data reveals about the person"
}
\`\`\``;
}

/**
 * Send prompt to AI and parse response
 */
async function analyzeWithPrompt(prompt, providerId, model, source, parsedData) {
  const provider = await getProviderById(providerId);
  if (!provider || !provider.enabled) {
    return { error: 'Provider not found or disabled' };
  }

  const result = await callProviderAI(provider, model, prompt);
  if (result.error) return { error: result.error };

  const analysis = parseImportAnalysisResponse(result.text || '', source, parsedData, prompt);
  if (!analysis) return { error: UNREADABLE_REPLY };
  return { ...analysis, suggestedDocuments: await Promise.all(analysis.suggestedDocuments.map(markReplacement)) };
}

// `replaces` is ours to state, never the model's: saving such a document
// overwrites a file, so the tab asks with "Replace" instead of "Save".
async function markReplacement({ replaces: _modelClaim, ...doc }) {
  const { data: filename } = documentFilenameSchema.safeParse(doc.filename);
  const existing = filename ? await findExistingDocument(filename) : null;
  // The document keeps its title, which the user can have changed.
  return existing ? { ...doc, filename: existing.filename, title: existing.title ?? doc.title, replaces: true } : doc;
}

// Empty lists and blank strings, at any depth, are nothing to show.
function hasContent(value) {
  if (typeof value === 'string') return value.trim().length > 0;
  if (value && typeof value === 'object') return Object.values(value).some(hasContent);
  return typeof value === 'number';
}

// The Import tab renders these as React children and percentages, so a model's
// other shapes (objects, text for a list, words for a score) must not reach it.
const textList = (value) => (Array.isArray(value) ? value : [])
  .filter((item) => typeof item === 'string' && item.trim());

function readInsights(raw) {
  const insights = isPlainObject(raw) ? raw : {};
  const inferred = isPlainObject(insights.personalityInferences) ? insights.personalityInferences : {};
  const bigFive = Object.fromEntries(Object.entries(isPlainObject(inferred.bigFive) ? inferred.bigFive : {})
    .filter(([trait, score]) => ['O', 'C', 'E', 'A', 'N'].includes(trait)
      && typeof score === 'number' && score >= 0 && score <= 1));
  const personalityInferences = {
    ...(Object.keys(bigFive).length > 0 && { bigFive }),
    values: textList(inferred.values),
    interests: textList(inferred.interests),
  };
  return {
    patterns: textList(insights.patterns),
    preferences: textList(insights.preferences),
    // The tab draws the section heading for any object here, so omit an empty one.
    ...(hasContent(personalityInferences) && { personalityInferences }),
  };
}

// A non-text label would crash the tab the same way, and the save route refuses it.
function readSuggestedDocument(doc) {
  const unusable = ['filename', 'title', 'category'].filter((key) => typeof doc[key] !== 'string');
  return Object.fromEntries(Object.entries(doc).filter(([key]) => !unusable.includes(key)));
}

/**
 * Parse AI response for import analysis. `null` when the reply holds no
 * insights, documents or summary: that is no result, not an empty one.
 */
function parseImportAnalysisResponse(response, source, parsedData, promptToStrip = '') {
  const responseSource = promptToStrip && response.includes(promptToStrip)
    ? response.replace(promptToStrip, '')
    : response;
  // A top-level array is not the asked shape; its first item must not stand in for the answer.
  if (/^\s*(?:```(?:json)?\s*)?\[/.test(responseSource)) return null;
  const { value: parsed } = extractJson(responseSource, {
    // Import prompts contain a fenced response shape. Walk all balanced
    // candidates and prefer an analysis-shaped object after any prompt echo.
    skipInnerFence: true,
    shapePredicate: (value) => value && typeof value === 'object' && !Array.isArray(value)
      && ('insights' in value || 'suggestedDocuments' in value || 'rawSummary' in value),
  });

  const insights = readInsights(parsed?.insights);
  const suggestedDocuments = (Array.isArray(parsed?.suggestedDocuments) ? parsed.suggestedDocuments : [])
    .filter((doc) => typeof doc?.content === 'string' && doc.content.trim())
    .map(readSuggestedDocument);
  const rawSummary = typeof parsed?.rawSummary === 'string' ? parsed.rawSummary : '';
  if (![insights, suggestedDocuments, rawSummary].some(hasContent)) return null;

  return {
    source,
    itemCount: Array.isArray(parsedData) ? parsedData.length : parsedData.playCount,
    insights,
    suggestedDocuments,
    rawSummary
  };
}

/**
 * Analyze imported data and extract personality insights
 */
export async function analyzeImportedData(source, rawData, providerId, model) {
  let parsedData;
  let dataDescription;

  // Parse based on source
  switch (source) {
    case 'goodreads': {
      parsedData = parseGoodreadsCSV(rawData);
      if (parsedData.length === 0) {
        return { error: 'No books found in Goodreads export. Make sure you exported your library.' };
      }
      const topRated = parsedData.filter(b => b.rating >= 4).slice(0, 20);
      // Without 20 such books, others fill the list: many libraries hold no ratings.
      const others = parsedData.filter(b => !(b.rating >= 4)).slice(0, 20 - topRated.length);
      const authors = [...new Set(parsedData.map(b => b.author).filter(Boolean))].slice(0, 20);
      const shelves = [...new Set(parsedData.flatMap(b => b.shelves || []))].slice(0, 15);
      dataDescription = `Reading History (${parsedData.length} books):\n` +
        `Top-rated books: ${topRated.map(b => `"${b.title}" by ${b.author} (${b.rating}/5)`).join(', ')}\n` +
        (others.length ? `Other books: ${others.map(b => `"${b.title}" by ${b.author} (${b.rating ? `${b.rating}/5` : 'not rated'})`).join(', ')}\n` : '') +
        `Favorite authors: ${authors.join(', ')}\n` +
        `Shelves/genres: ${shelves.join(', ')}\n` +
        `Sample reviews: ${parsedData.filter(b => b.review).slice(0, 3).map(b => `"${b.title}": ${b.review?.substring(0, 200)}...`).join('\n')}`;
      break;
    }

    case 'spotify': {
      parsedData = parseSpotifyJSON(rawData);
      if (!parsedData.artists || parsedData.artists.length === 0) {
        return { error: 'No listening data found in Spotify export.' };
      }
      const topArtists = parsedData.artists.slice(0, 15);
      const topTracks = parsedData.tracks?.slice(0, 15) || [];
      const totalHours = Math.round(parsedData.msPlayed / 3600000);
      dataDescription = `Listening History (${parsedData.playCount} plays, ${totalHours} hours tracked):\n` +
        `Top artists: ${topArtists.map(a => `${a.artistName} (${Math.round(a.msPlayed / 60000)} min)`).join(', ')}\n` +
        `Top tracks: ${topTracks.map(t => `"${t.trackName}" by ${t.artistName}`).join(', ')}`;
      break;
    }

    case 'letterboxd': {
      parsedData = parseLetterboxdCSV(rawData);
      if (parsedData.length === 0) {
        return { error: 'No films found in Letterboxd export.' };
      }
      const topRated = parsedData.filter(f => f.rating >= 4).slice(0, 20);
      // Without 20 such films, others from the file fill the list: a file can hold titles and years only.
      const others = parsedData.filter(f => !(f.rating >= 4)).slice(0, 20 - topRated.length);
      const tags = [...new Set(parsedData.flatMap(f => f.tags || []))].slice(0, 15);
      dataDescription = `Film History (${parsedData.length} films):\n` +
        `Top-rated films: ${topRated.map(f => `"${f.title}" (${f.year}) - ${f.rating}/5`).join(', ')}\n` +
        (others.length ? `Other films: ${others.map(f => `"${f.title}"${f.year ? ` (${f.year})` : ''} - ${f.rating ? `${f.rating}/5` : 'not rated'}`).join(', ')}\n` : '') +
        `Tags/themes: ${tags.join(', ')}\n` +
        `Sample reviews: ${parsedData.filter(f => f.review).slice(0, 3).map(f => `"${f.title}": ${f.review?.substring(0, 200)}...`).join('\n')}`;
      break;
    }

    case 'ical': {
      parsedData = parseICalData(rawData);
      if (parsedData.length === 0) {
        return { error: 'No events found in calendar export.' };
      }
      const recurring = parsedData.filter(e => e.recurring);
      const categories = [...new Set(parsedData.flatMap(e => e.categories || []))];
      const eventTypes = {};
      const typeHours = {};
      parsedData.forEach(e => {
        const type = categorizeEvent(e.summary);
        eventTypes[type] = (eventTypes[type] || 0) + 1;
        const hours = eventHours(e);
        if (hours > 0) typeHours[type] = (typeHours[type] || 0) + hours;
      });
      dataDescription = `Calendar Analysis (${parsedData.length} events, ${recurring.length} recurring):\n` +
        `Event types: ${Object.entries(eventTypes).map(([k, v]) => `${k}: ${v}`).join(', ')}\n` +
        `Hours per type, without all-day events and with a recurring event counted once: ${Object.entries(typeHours).map(([k, v]) => `${k}: ${hoursText(v)}`).join(', ') || 'none'}\n` +
        `Categories: ${categories.join(', ')}\n` +
        `Recurring commitments: ${recurring.slice(0, 10).map(e => `${e.summary} (${[e.repeats, eventHours(e) > 0 && hoursText(eventHours(e))].filter(Boolean).join(', ')})`).join('; ')}`;
      break;
    }

    default:
      return { error: `Unknown import source: ${source}` };
  }

  // Build analysis prompt
  const prompt = await buildPrompt('twin-import-analyzer', {
    source,
    dataDescription,
    itemCount: Array.isArray(parsedData) ? parsedData.length : parsedData.playCount
  }).catch(() => null);

  if (!prompt) {
    // Fallback to inline prompt
    const fallbackPrompt = buildImportAnalyzerPrompt(source, dataDescription);
    return analyzeWithPrompt(fallbackPrompt, providerId, model, source, parsedData);
  }

  return analyzeWithPrompt(prompt, providerId, model, source, parsedData);
}

// `behavioral` holds the test suites: no prompt, analysis or export reads a document saved there.
const savedCategory = (category) => documentCategoryEnum.exclude(['behavioral']).safeParse(category).data ?? 'enrichment';

/**
 * Save imported analysis as a document. Replaces the text of a same-named document unless
 * `createOnly`, which throws a 409 instead: pass it for any save no one confirmed.
 */
export async function saveImportAsDocument(source, suggestedDoc, { createOnly = false } = {}) {
  const { content } = suggestedDoc;
  // A model may have written these: keep them inside what documentMetaSchema accepts.
  const title = typeof suggestedDoc.title === 'string' ? suggestedDoc.title.slice(0, 200) : '';
  const category = savedCategory(suggestedDoc.category);
  const filename = documentFilenameSchema.parse(suggestedDoc.filename);

  // Check if document already exists
  let existingDoc = null;
  if (!createOnly) {
    // On a case-insensitive disk the file may be listed under another spelling.
    const target = (await findExistingDocument(filename))?.filename ?? filename;
    existingDoc = (await loadMeta()).documents.find(d => d.filename === target);
  }

  if (existingDoc) {
    return updateDocument(existingDoc.id, { content });
  }

  // Create new document
  return createDocument({
    filename,
    title: title || filename.replace(/\.md$/i, '').slice(0, 200),
    category,
    content,
    enabled: true,
    priority: 5
  }, { createOnly });
}

/**
 * Get list of supported import sources
 */
export function getImportSources() {
  // `sends` names what analyzeImportedData puts in the prompt for the source: change them together.
  return [
    {
      id: 'goodreads',
      name: 'Goodreads',
      description: 'Import your reading history to analyze literary preferences and themes',
      format: 'CSV',
      sends: 'how many books you read, the titles, authors and your ratings of up to 20 of them, those you rated 4 or 5 first, up to 20 authors, up to 15 shelf names, and the start of up to three reviews',
      instructions: 'Go to My Books > Import/Export > Export Library. Download the CSV file.'
    },
    {
      id: 'spotify',
      name: 'Spotify',
      description: 'Import listening history to analyze music preferences and emotional patterns',
      format: 'JSON',
      interactive: true,
      sends: 'your number of plays and hours, your 15 most played artists with their listening time, and your 15 most played tracks',
      instructions: 'Use the PortOS managed browser to sign in and request Extended Streaming History, or upload the JSON export manually.'
    },
    {
      id: 'letterboxd',
      name: 'Letterboxd',
      description: 'Import film diary to analyze viewing preferences and aesthetic tastes',
      format: 'CSV',
      sends: 'the titles, years and your ratings of up to 20 films, those you rated 4 or higher first, up to 15 tags, and the start of up to three reviews',
      instructions: 'Go to Settings > Import & Export > Export Your Data. Download the diary.csv or films.csv.'
    },
    {
      id: 'ical',
      name: 'Calendar (iCal)',
      description: 'Import calendar to analyze routine patterns and time allocation',
      format: 'ICS',
      sends: 'how many events and hours you have of each kind, your category names, and the titles of up to ten recurring events with how often they repeat and how long they take',
      instructions: 'Export your calendar as .ics file from Google Calendar, Apple Calendar, or Outlook.'
    }
  ];
}

/**
 * Analyze a pasted personality assessment without session management.
 * Applies traits, creates new documents and returns gap recommendations. It never
 * writes over an existing document: those come back in `suggestedDocuments`.
 */
export async function analyzeAssessment(content, { providerId, model, effort } = {}) {
  console.log(`🧪 [${now()}] Assessment analysis: provider=${providerId}, model=${model}, content=${content.length} chars`);

  // 1. Load bounded twin context and cap pasted assessment before LLM call
  const { text: twinContent, ...context } = await getTwinContext({ maxChars: MAX_TWIN_CONTENT_CHARS });
  const boundedContent = assertContentFitsWindow(content, { contentMax: MAX_ANALYSIS_INPUT_CHARS, label: 'Assessment' });
  const meta = await loadMeta();
  const currentTraits = meta.traits || {};
  const confidenceBefore = meta.confidence?.overall || 0;

  // 2. Build analysis prompt
  const analysisPrompt = await buildPrompt('twin-interview-analyze', {
    twinContent: twinContent || 'No existing twin documents yet.',
    currentTraits: JSON.stringify(currentTraits, null, 2) || '{}',
    pastedContent: boundedContent
  }).catch(() => null);

  if (!analysisPrompt) {
    return { error: 'Analysis prompt template not found' };
  }

  const provider = providerId ? await getProviderById(providerId) : await getActiveProvider();
  if (!provider || !provider.enabled) {
    return { error: 'Provider not found or disabled' };
  }
  const resolvedModel = model || provider.defaultModel;

  // 3. Call AI for analysis
  console.log(`🧪 [${now()}] Calling ${provider.id} (${resolvedModel}), prompt=${analysisPrompt.length} chars`);
  const aiResponse = await callProviderAI(provider, resolvedModel, analysisPrompt, { effort });

  if (aiResponse.error) {
    return { error: aiResponse.error };
  }

  const parsed = parseTraitsResponse(aiResponse.text, analysisPrompt);
  if (parsed.error) {
    return { error: parsed.error };
  }

  // 4. Apply the traits that pass validation; a reply with nothing usable is no result
  const traitsUpdated = mergeTraits({}, parsed);
  const hasTraits = Object.keys(traitsUpdated).length > 0;
  const suggestions = Array.isArray(parsed.suggestedDocuments) ? parsed.suggestedDocuments : [];
  const newDimensions = textList([parsed.newDimensions].flat());
  const summary = typeof parsed.summary === 'string' ? parsed.summary.trim() : '';
  if (!hasTraits && !suggestions.length && !newDimensions.length && !summary) return { error: UNREADABLE_REPLY };
  if (hasTraits) await updateTraits(traitsUpdated);

  // 5. Create new documents; hand existing ones back for the user to replace
  const docsCreated = [];
  const replacements = [];
  const documentsSkipped = [];
  for (const doc of suggestions) {
    const filenameResult = documentFilenameSchema.safeParse(doc?.filename);
    if (!filenameResult.success) {
      documentsSkipped.push({ filename: typeof doc?.filename === 'string' ? doc.filename : null, reason: 'invalid_filename' });
      continue;
    }
    const filename = filenameResult.data;
    if (typeof doc.content !== 'string' || !doc.content) {
      documentsSkipped.push({ filename, reason: 'invalid_content' });
      continue;
    }
    const suggestion = {
      filename,
      title: typeof doc.title === 'string' && doc.title ? doc.title : filename.replace(/\.md$/i, ''),
      category: savedCategory(doc.category),
      content: doc.content
    };
    const failure = await saveImportAsDocument('interview', suggestion, { createOnly: true })
      .then(() => null, (err) => err);
    if (!failure) {
      docsCreated.push(filename);
      continue;
    }
    const existing = failure.code === 'CONFLICT'
      ? await findExistingDocument(filename).catch(() => null)
      : null;
    if (!existing) {
      console.warn('⚠️ Digital twin assessment could not save a suggested document');
      documentsSkipped.push({ filename, reason: 'save_failed' });
      continue;
    }
    // The document keeps its title, which the user can have changed.
    replacements.push({
      ...suggestion,
      filename: existing.filename,
      title: existing.title || suggestion.title,
      replaces: true
    });
  }

  // 6. Recalculate confidence with updated content and traits
  const confidenceResult = await refreshLocalConfidence();
  const confidenceAfter = confidenceResult.confidence?.overall || confidenceBefore;

  // 7. Get gap recommendations
  const gaps = await getGapRecommendations();

  const analysisResult = {
    traitsUpdated,
    documentsCreated: docsCreated,
    suggestedDocuments: replacements,
    documentsSkipped,
    newDimensions,
    confidenceDelta: { before: confidenceBefore, after: confidenceAfter },
    summary: summary || 'Analysis complete. Twin profile updated.',
    context
  };

  digitalTwinEvents.emit('interview:analyzed', { analysisResult });
  console.log(`🧪 [${now()}] Assessment complete: ${docsCreated.length} created, ${replacements.length} awaiting replace, ${documentsSkipped.length} skipped, ${Object.keys(traitsUpdated).length} trait categories`);

  return { analysisResult, gaps };
}
