/**
 * Apple Health XML Import Service
 *
 * Dependency-free streaming parser for Apple Health exports (500MB+).
 * Normalizes HK identifiers to metric names matching JSON ingest format.
 * Emits WebSocket progress events every 10k records.
 */

import { emitToOperatorsOn } from './socketIo.js';
import { createReadStream } from 'node:fs';
import { unlink } from 'node:fs/promises';
import { extractDateStr, listDayFiles, readDayFile, writeDayFile, upsertPoints, queueHealthDayMutation } from './appleHealthIngest.js';
import { createAppleHealthRecordStream } from './appleHealthXmlParser.js';
import { bucketFor } from '../lib/objects.js';
import { createFileWriteQueue } from '../lib/fileWriteQueue.js';
import { healthPointOrigin } from '../lib/appleHealthPoints.js';

// === Mapping Tables ===

const XML_TO_METRIC_NAME = {
  // Core vitals
  'hkquantitytypeidentifierheartrate': 'heart_rate',
  'hkquantitytypeidentifierheartratevariabilitysdnn': 'heart_rate_variability_sdnn',
  'hkquantitytypeidentifierrestingheartrate': 'resting_heart_rate',
  'hkquantitytypeidentifierwalkingheartrateaverage': 'walking_heart_rate_average',
  'hkquantitytypeidentifierheartraterecoveryoneminute': 'heart_rate_recovery',
  'hkquantitytypeidentifieroxygensaturation': 'blood_oxygen_saturation',
  'hkquantitytypeidentifierrespiratoryrate': 'respiratory_rate',
  'hkquantitytypeidentifierbodytemperature': 'body_temperature',
  'hkquantitytypeidentifiervo2max': 'vo2_max',

  // Activity
  'hkquantitytypeidentifierstepcount': 'step_count',
  'hkquantitytypeidentifieractiveenergyburned': 'active_energy',
  'hkquantitytypeidentifierbasalenergyburned': 'basal_energy_burned',
  'hkquantitytypeidentifierdistancewalkingrunning': 'walking_running_distance',
  'hkquantitytypeidentifierflightsclimbed': 'flights_climbed',
  'hkquantitytypeidentifierappleexercisetime': 'apple_exercise_time',
  'hkquantitytypeidentifierapplestandtime': 'apple_stand_time',
  'hkcategorytypeidentifierapplestandhour': 'apple_stand_hour',
  'hkquantitytypeidentifierphysicaleffort': 'physical_effort',
  'hkquantitytypeidentifiertimeindaylight': 'time_in_daylight',

  // Walking metrics
  'hkquantitytypeidentifierwalkingspeed': 'walking_speed',
  'hkquantitytypeidentifierwalkingsteplength': 'walking_step_length',
  'hkquantitytypeidentifierwalkingdoublesupportpercentage': 'walking_double_support_percentage',
  'hkquantitytypeidentifierwalkingasymmetrypercentage': 'walking_asymmetry_percentage',
  'hkquantitytypeidentifierstairdescentspeed': 'stair_speed_down',
  'hkquantitytypeidentifierstairascentspeed': 'stair_speed_up',
  'hkquantitytypeidentifierapplewalkingsteadiness': 'walking_steadiness',
  'hkquantitytypeidentifiersixminutewalktestdistance': 'six_minute_walk_test',

  // Running
  'hkquantitytypeidentifierrunningspeed': 'running_speed',
  'hkquantitytypeidentifierrunningpower': 'running_power',
  'hkquantitytypeidentifierrunningverticaloscillation': 'running_vertical_oscillation',
  'hkquantitytypeidentifierrunninggroundcontacttime': 'running_ground_contact_time',
  'hkquantitytypeidentifierrunningstridelength': 'running_stride_length',

  // Cycling
  'hkquantitytypeidentifierdistancecycling': 'distance_cycling',
  'hkquantitytypeidentifiercyclingspeed': 'cycling_speed',
  'hkquantitytypeidentifiercyclingcadence': 'cycling_cadence',
  'hkquantitytypeidentifiercyclingpower': 'cycling_power',
  'hkquantitytypeidentifiercyclingfunctionalthresholdpower': 'cycling_ftp',

  // Cardiovascular
  'hkquantitytypeidentifierbloodpressuresystolic': 'blood_pressure_systolic',
  'hkquantitytypeidentifierbloodpressurediastolic': 'blood_pressure_diastolic',

  // Body measurements
  'hkquantitytypeidentifierbodymass': 'body_mass',
  'hkquantitytypeidentifierbodymassindex': 'body_mass_index',
  'hkquantitytypeidentifierbodyfatpercentage': 'body_fat_percentage',
  'hkquantitytypeidentifierleanbodymass': 'lean_body_mass',
  'hkquantitytypeidentifierheight': 'height',

  // Sleep
  'hkcategorytypeidentifiersleepanalysis': 'sleep_analysis',
  'hkquantitytypeidentifierapplesleepingbreathingdisturbances': 'breathing_disturbances',

  // Audio exposure
  'hkquantitytypeidentifierenvironmentalaudioexposure': 'environmental_audio_exposure',
  'hkquantitytypeidentifierheadphoneaudioexposure': 'headphone_audio_exposure',
  'hkquantitytypeidentifierenvironmentalsoundreduction': 'environmental_sound_reduction',

  // Other categories
  'hkcategorytypeidentifierhandwashingevent': 'handwashing',
  'hkcategorytypeidentifiermindfulsession': 'mindful_session',
};

const SLEEP_STAGE_MAP = {
  'hkcategoryvaluesleepanalysisasleepdeep': 'deep',
  'hkcategoryvaluesleepanalysisasleeprem': 'rem',
  'hkcategoryvaluesleepanalysisasleepcore': 'core',
  'hkcategoryvaluesleepanalysisawake': 'awake',
  'hkcategoryvaluesleepanalysisinbed': 'inBed',
  // Sleep without stages: the current name, and the one from before iOS 16.
  'hkcategoryvaluesleepanalysisasleepunspecified': 'asleep',
  'hkcategoryvaluesleepanalysisasleep': 'asleep',
};

// === Pure Functions ===

/**
 * Normalize an XML Record node into a standard data point.
 * Uses lowercase attribute names (matching the parser's lowercase-name mode).
 *
 * @param {Object} node - Record node with lowercase attribute names
 * @returns {{ metricName: string, dateStr: string, dataPoint: Object }|null}
 */
export function normalizeXmlRecord(node) {
  const attrs = node.attributes;
  const type = attrs.type;
  const value = attrs.value;
  const startdate = attrs.startdate;
  const enddate = attrs.enddate;
  const unit = attrs.unit;
  const sourcename = attrs.sourcename;

  if (!type || !startdate) return null;

  const typeLower = type.toLowerCase();
  const metricName = XML_TO_METRIC_NAME[typeLower] ?? typeLower;

  const dateStr = extractDateStr(startdate);
  if (!dateStr) return null;

  // Sleep analysis: categorical value → duration-based stage data
  if (typeLower === 'hkcategorytypeidentifiersleepanalysis') {
    const durationHours = enddate
      ? (new Date(enddate) - new Date(startdate)) / 3600000
      : 0;
    const valueLower = value?.toLowerCase() ?? '';
    const stage = SLEEP_STAGE_MAP[valueLower] ?? value ?? 'unknown';
    const dataPoint = { date: startdate, end: enddate ?? startdate, stage, durationHours, src: sourcename ?? null, origin: 'xml' };
    return { metricName, dateStr, dataPoint };
  }

  // Heart rate: include end timestamp
  if (typeLower === 'hkquantitytypeidentifierheartrate') {
    const parsed = parseFloat(value);
    if (!Number.isFinite(parsed)) return null;
    const dataPoint = {
      date: startdate,
      qty: parsed,
      unit: unit ?? null,
      src: sourcename ?? null,
      end: enddate ?? null,
      origin: 'xml',
    };
    return { metricName, dateStr, dataPoint };
  }

  // All other numeric types
  const parsed = parseFloat(value);
  if (!Number.isFinite(parsed)) return null;
  const dataPoint = {
    date: startdate,
    qty: parsed,
    unit: unit ?? null,
    src: sourcename ?? null,
    origin: 'xml',
  };
  return { metricName, dateStr, dataPoint };
}

// === Aggregation ===

// step_count and sleep_analysis collapse to one aggregate per day per source
// device. Apple Health emits per-activity step records, often from several
// devices (iPhone + Watch) covering the same walk, and several sleep sources can
// record the same night, so summing across sources would double-count: keep one
// aggregate per `src` and defer picking the source of truth to read time (see
// `pickDaySumPoints` in appleHealthQuery.js).
//
// These are accumulated in memory across the WHOLE file (days x sources, small
// even for a 3GB export) and written only once at the end. Flushing a partial
// aggregate mid-day would key it by whichever record happened to sit at a flush
// boundary; a newer export moves the boundary, so the old partial would survive
// next to the new total and inflate it (#17312).
const SLEEP_STAGES = ['deep', 'rem', 'core', 'awake', 'inBed', 'asleep'];

function newAggregate(metricName, point) {
  if (metricName === 'step_count') {
    return { date: point.date, qty: 0, unit: point.unit ?? null, src: point.src ?? null, origin: 'xml' };
  }
  return {
    date: point.date, totalSleep: 0, deep: 0, rem: 0, core: 0, awake: 0, inBed: 0, asleep: 0,
    src: point.src ?? null, origin: 'xml',
  };
}

// Samples of one source with a shorter pause between them are one night.
const SLEEP_SESSION_GAP_MS = 3 * 60 * 60 * 1000;

/**
 * Sum the sleep samples of the whole file per source on the day the person wakes up, as Apple's Health app does.
 * That is the local day of the last end time of the session, in the offset of the sample itself.
 *
 * @returns {Map<string, Map<string, Map<string|null, Object>>>} the same shape as the other aggregates
 */
function aggregateSleep(samples) {
  const aggregates = new Map();
  for (const ofSource of Map.groupBy(samples, (sample) => sample.src).values()) {
    const timed = ofSource.map((sample) => ({ sample, start: Date.parse(sample.date), end: Date.parse(sample.end) }))
      .filter(({ start, end }) => Number.isFinite(start) && Number.isFinite(end))
      .sort((a, b) => a.start - b.start);
    let session = [];
    let last = null;
    const close = () => {
      const dateStr = extractDateStr(last.sample.end);
      for (const { sample } of session) accumulateAggregate(aggregates, dateStr, 'sleep_analysis', sample);
    };
    for (const entry of timed) {
      if (last && entry.start - last.end >= SLEEP_SESSION_GAP_MS) {
        close();
        session = [];
        last = null;
      }
      session.push(entry);
      if (!last || entry.end > last.end) last = entry;
    }
    if (last) close();
  }
  return aggregates;
}

/** Fold one record into its day/metric/source aggregate; `date` tracks the earliest startdate. */
function accumulateAggregate(aggregates, dateStr, metricName, point) {
  if (!aggregates.has(dateStr)) aggregates.set(dateStr, new Map());
  const byMetric = aggregates.get(dateStr);
  if (!byMetric.has(metricName)) byMetric.set(metricName, new Map());
  const bySrc = byMetric.get(metricName);
  const src = point.src ?? null;
  if (!bySrc.has(src)) bySrc.set(src, newAggregate(metricName, point));
  const agg = bySrc.get(src);

  if (point.date < agg.date) agg.date = point.date;
  if (metricName === 'step_count') {
    agg.qty += point.qty || 0;
    return;
  }
  if (SLEEP_STAGES.includes(point.stage)) agg[point.stage] += point.durationHours || 0;
  agg.totalSleep = agg.deep + agg.rem + agg.core + agg.asleep;
}

// === Main Export ===

const FLUSH_INTERVAL = 200000; // Flush to disk every 200K records to stay under memory limits

// Two imports must not interleave their first and subsequent writes of a metric.
const queueXmlImport = createFileWriteQueue();
const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_OFFSET_MS = 14 * 60 * 60 * 1000;
const dayMetricKey = (dateStr, metricName) => JSON.stringify([dateStr, metricName]);
const ZONED_TIMESTAMP = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(?:\.\d+)? ?(?:Z|[+-]\d{2}:?\d{2})$/;
const pointInstant = (point) => ZONED_TIMESTAMP.test(point.date) ? Date.parse(point.date) : NaN;
const instantKey = (point, instant) => JSON.stringify([point.src ?? null, instant]);

/**
 * Find old local days that could hold a batch's samples under a different
 * offset. Keep the instant sets only for this batch. A day with no incoming
 * records still needs cleanup, but only for samples positively matched there.
 */
function findAlternateDays(dayBuckets, writtenMetrics) {
  const alternateDays = new Map();
  for (const [dateStr, metrics] of Object.entries(dayBuckets)) {
    for (const [metricName, points] of Object.entries(metrics)) {
      let earliest = Infinity;
      let latest = -Infinity;
      const instants = new Set();
      for (const point of points) {
        const instant = pointInstant(point);
        if (!Number.isFinite(instant)) continue;
        earliest = Math.min(earliest, instant);
        latest = Math.max(latest, instant);
        instants.add(instantKey(point, instant));
      }
      const firstDay = Math.floor((earliest - MAX_OFFSET_MS) / DAY_MS);
      const lastDay = Math.floor((latest + MAX_OFFSET_MS) / DAY_MS);
      for (let day = firstDay; day <= lastDay; day++) {
        const candidate = new Date(day * DAY_MS).toISOString().slice(0, 10);
        if (candidate === dateStr || Object.hasOwn(dayBuckets[candidate] ?? {}, metricName)
          || writtenMetrics.has(dayMetricKey(candidate, metricName))) continue;
        if (!alternateDays.has(candidate)) alternateDays.set(candidate, new Map());
        const byMetric = alternateDays.get(candidate);
        if (!byMetric.has(metricName)) byMetric.set(metricName, []);
        byMetric.get(metricName).push({ destinationDate: dateStr, instants });
      }
    }
  }
  return alternateDays;
}

async function removeMovedPoints(alternateDays) {
  for (const [dateStr, candidates] of alternateDays) {
    await queueHealthDayMutation(dateStr, async () => {
      const dayData = await readDayFile(dateStr);
      const changedMetrics = [];
      const destinations = new Map();
      for (const [metricName, matches] of candidates) {
        const existing = dayData.metrics[metricName] ?? [];
        const matchingPoints = new Set();
        for (const { destinationDate, instants } of matches) {
          const possible = existing.filter((point) => healthPointOrigin(point) === 'xml'
            && instants.has(instantKey(point, pointInstant(point))));
          if (possible.length === 0) continue;

          // Restore can replace the destination between its write and this
          // admitted cycle. Remove the old copy only if the new one survived.
          if (!destinations.has(destinationDate)) destinations.set(destinationDate, await readDayFile(destinationDate));
          const destinationPoints = destinations.get(destinationDate).metrics[metricName] ?? [];
          const persisted = new Set(destinationPoints.filter((point) => healthPointOrigin(point) === 'xml')
            .map((point) => instantKey(point, pointInstant(point))));
          for (const point of possible) {
            if (persisted.has(instantKey(point, pointInstant(point)))) matchingPoints.add(point);
          }
        }
        if (matchingPoints.size === 0) continue;
        const kept = existing.filter((point) => !matchingPoints.has(point));
        if (kept.length) dayData.metrics[metricName] = kept;
        else delete dayData.metrics[metricName];
        changedMetrics.push(metricName);
      }
      if (changedMetrics.length) await writeDayFile(dateStr, dayData, changedMetrics);
    });
  }
}

/** Replace the XML snapshot on the first write of each day/metric, then append later batches. */
async function flushDayBuckets(dayBuckets, writtenMetrics) {
  const alternateDays = findAlternateDays(dayBuckets, writtenMetrics);
  for (const [dateStr, metrics] of Object.entries(dayBuckets)) {
    // Admission is per day, so a live health restore can run between days and
    // every later day re-reads the restored file rather than a stale one.
    await queueHealthDayMutation(dateStr, async () => {
      const dayData = await readDayFile(dateStr);
      for (const [metricName, newPoints] of Object.entries(metrics)) {
        const key = dayMetricKey(dateStr, metricName);
        const existing = dayData.metrics[metricName] ?? [];
        const kept = existing.filter((point) => healthPointOrigin(point) !== 'xml');
        const earlierBatch = writtenMetrics.has(key)
          ? existing.filter((point) => healthPointOrigin(point) === 'xml')
          : [];
        const { result } = upsertPoints(earlierBatch, newPoints);
        dayData.metrics[metricName] = [...kept, ...result];
      }
      const changedMetrics = Object.keys(metrics);
      await writeDayFile(dateStr, dayData, changedMetrics);
      for (const metricName of changedMetrics) writtenMetrics.add(dayMetricKey(dateStr, metricName));
    });
  }

  // Persist the replacement before removing its displaced copy.
  await removeMovedPoints(alternateDays);
}

/**
 * Write the whole-file step aggregates. For each day, metric and source the
 * single new aggregate REPLACES every existing XML point of that source (not just
 * the one with an equal timestamp), so partials stranded by an earlier import
 * are repaired. HAE points and other sources are untouched.
 *
 * @param {Map<string, Map<string, Map<string|null, Object>>>} aggregates
 */
async function flushAggregates(aggregates) {
  for (const [dateStr, byMetric] of aggregates) {
    await queueHealthDayMutation(dateStr, async () => {
      const dayData = await readDayFile(dateStr);
      for (const [metricName, bySrc] of byMetric) {
        const kept = (dayData.metrics[metricName] || []).filter(
          (p) => !(healthPointOrigin(p) === 'xml' && bySrc.has(p.src ?? null)),
        );
        dayData.metrics[metricName] = [...kept, ...bySrc.values()];
      }
      await writeDayFile(dateStr, dayData, [...byMetric.keys()]);
    });
  }
}

/**
 * Replace the XML sleep points of every day between the first and the last sample, so a part of a night that an
 * earlier import filed under its evening goes too. The latest day is written first: a night is stored on the day
 * of waking before its old part disappears.
 */
async function flushSleep(aggregates, firstDay) {
  const lastDay = [...aggregates.keys()].sort().at(-1);
  if (!lastDay) return;
  const stored = (await listDayFiles()).filter((dateStr) => dateStr >= firstDay && dateStr <= lastDay);
  for (const dateStr of [...new Set([...stored, ...aggregates.keys()])].sort().reverse()) {
    await queueHealthDayMutation(dateStr, async () => {
      const dayData = await readDayFile(dateStr);
      const existing = dayData.metrics.sleep_analysis ?? [];
      const kept = existing.filter((point) => healthPointOrigin(point) !== 'xml');
      const nights = [...(aggregates.get(dateStr)?.get('sleep_analysis').values() ?? [])];
      if (!nights.length && kept.length === existing.length) return;
      if (kept.length || nights.length) dayData.metrics.sleep_analysis = [...kept, ...nights];
      else delete dayData.metrics.sleep_analysis;
      await writeDayFile(dateStr, dayData, ['sleep_analysis']);
    });
  }
}

/**
 * Stream-parse an Apple Health export.xml file with the dependency-free
 * `<Record>` parser. Accumulates records in batches, flushing to disk
 * periodically to avoid OOM.
 *
 * @param {string} filePath - Absolute path to the XML file (temp upload)
 * @param {Object|null} io - Socket.IO server instance for progress events
 * @param {{ flushInterval?: number }} [options] - Records between intermediate flushes
 * @returns {Promise<{ days: number, records: number }>}
 */
export function importAppleHealthXml(filePath, io = null, { flushInterval = FLUSH_INTERVAL } = {}) {
  return queueXmlImport(() => runXmlImport(filePath, io, flushInterval));
}

async function runXmlImport(filePath, io, flushInterval) {
  // dayBuckets: { [dateStr]: { [metricName]: [...dataPoints] } }
  let dayBuckets = {};
  const writtenMetrics = new Set();
  const aggregates = new Map();
  const sleepSamples = [];
  let firstSleepDay = null;
  let processedRecords = 0;
  let lastFlush = 0;
  const allDays = new Set();
  let pendingFlush;

  const inputStream = createReadStream(filePath);

  try {
    await new Promise((resolve, reject) => {
      const parser = createAppleHealthRecordStream({
        onRecord: (node) => {
          const normalized = normalizeXmlRecord(node);
          if (!normalized) return;

          const { metricName, dateStr, dataPoint } = normalized;

          if (metricName === 'sleep_analysis') {
            sleepSamples.push(dataPoint);
            if (!firstSleepDay || dateStr < firstSleepDay) firstSleepDay = dateStr;
          } else if (metricName === 'step_count') {
            accumulateAggregate(aggregates, dateStr, metricName, dataPoint);
          } else {
            // dateStr and metricName both come from the uploaded export.
            const metrics = bucketFor(dayBuckets, dateStr, () => ({}));
            const points = metrics && bucketFor(metrics, metricName, () => []);
            if (!points) return;
            points.push(dataPoint);
          }
          // The day of a sleep sample is known once its night is complete.
          if (metricName !== 'sleep_analysis') allDays.add(dateStr);

          processedRecords++;

          if (processedRecords % 10000 === 0) {
            emitToOperatorsOn(io, 'health:xml:progress', { processed: processedRecords });
            console.log(`🍎 XML import progress: ${processedRecords} records`);
          }

          // Batch flush to prevent OOM — pause input stream, flush to disk, resume
          if (processedRecords - lastFlush >= flushInterval && !pendingFlush) {
            lastFlush = processedRecords;
            inputStream.pause();
            // The parser can deliver the rest of its current chunk after pause().
            const batch = dayBuckets;
            dayBuckets = {};
            pendingFlush = flushDayBuckets(batch, writtenMetrics).then(() => {
              console.log(`🍎 Flushed batch at ${lastFlush} records (${allDays.size} days total)`);
              pendingFlush = undefined;
              inputStream.resume();
            });
            pendingFlush.catch(reject);
          }
        },
      });

      // Malformed records can't throw here — records missing required attributes
      // are dropped by normalizeXmlRecord, so minor XML malformations are skipped
      // rather than fatal (matching the prior sax error-skip behavior).
      parser.on('finish', resolve);
      parser.on('error', reject);

      inputStream.on('error', reject);
      inputStream.pipe(parser);
    });

    await pendingFlush;
    console.log(`🍎 XML parsing done: ${processedRecords} raw records across ${allDays.size} days — flushing remaining`);

    // Final flush for remaining records
    await flushDayBuckets(dayBuckets, writtenMetrics);
    await flushAggregates(aggregates);
    const sleep = aggregateSleep(sleepSamples);
    for (const dateStr of sleep.keys()) allDays.add(dateStr);
    await flushSleep(sleep, firstSleepDay);
  } finally {
    // Runs on success AND on every rejection route (parser error, input-stream
    // error, rejected batch flush). Destroy before unlink: a batch-flush
    // rejection leaves the stream pause()d and still holding its fd, and on
    // Windows unlink fails while the file is open. An Apple Health export.xml
    // is routinely 0.5-3GB, so a leaked temp file is expensive.
    inputStream.destroy();
    await pendingFlush?.catch(() => {});
    // destroy() tears the fd down asynchronously, so wait for 'close' before
    // unlinking — on Windows the unlink fails while the handle is open and the
    // failure is swallowed below (same wait the ZIP write-stream cleanup does).
    if (!inputStream.closed) await new Promise((res) => inputStream.once('close', res));
    await unlink(filePath).catch(() => {});
  }

  console.log(`🍎 XML import complete: ${processedRecords} records across ${allDays.size} days`);

  return { days: allDays.size, records: processedRecords };
}
