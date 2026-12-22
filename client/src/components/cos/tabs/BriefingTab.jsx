import { useState, useEffect, useRef } from 'react';
import { Link } from '../../../lib/router/index.js';
import {
  Newspaper,
  RefreshCw,
  Calendar,
  ChevronDown,
  ChevronRight,
  CheckCircle,
  Cpu,
  Brain,
  Target,
  Activity,
  GitBranch
} from '../../icons';
import { triggerCosJob, getCosBriefings, getCosBriefing, getCosLatestBriefing } from '../../../services/apiAgents.js';
import { RapidReaderTrigger } from '../../RapidReader';
import MarkdownOutput from '../MarkdownOutput';
import BrailleSpinner from '../../BrailleSpinner';
import { formatWeekdayDate } from '../../../lib/formatters';
import { todayKeyInTimezone } from '../../../lib/timezone';
import useUserTimezone from '../../../hooks/useUserTimezone';
import Banner from '../../ui/Banner';
import EmptyState from '../../EmptyState';
import LoadFailedState from '../../ui/LoadFailedState';
import ListLoadError from '../../ui/ListLoadError';
import { useAsyncAction } from '../../../hooks/useAsyncAction';
import { useSocketResource } from '../../../hooks/useSocketResource';
import useUrlParams from '../../../hooks/useUrlParams';
import { subscribeSocketEvent } from '../../../hooks/useSocketEvent';

const AGENT_COMPLETED = 'cos:agent:completed';
const DAILY_BRIEFING_JOB = 'job-daily-briefing';
const BRIEFING_CHANGED = 'cos:briefing:changed';
const BRIEFING_EVENTS = [AGENT_COMPLETED, BRIEFING_CHANGED];
const isDailyBriefingAgent = agent => agent?.metadata?.jobId === DAILY_BRIEFING_JOB;
// A saved-briefing push carries only its date; agent payloads carry metadata.
const isBriefingSaved = payload => typeof payload?.date === 'string' && !payload.metadata;

const SECTION_ICONS = {
  'Task Queue': CheckCircle,
  'Agent Activity': Cpu,
  'Brain': Brain,
  'System': Activity,
  'Dev Branch': GitBranch,
  'Suggested Focus': Target,
  'Focus Areas': Target
};

const getSectionIcon = (title) => {
  for (const [key, Icon] of Object.entries(SECTION_ICONS)) {
    if (title.includes(key)) return Icon;
  }
  return ChevronRight;
};

// Flatten markdown into plain prose suitable for word-by-word reading.
// Drop heading/bullet/code markers but keep the surrounding text intact.
const stripMarkdown = (md) => {
  if (!md) return '';
  return md
    .split('\n')
    .map((line) => line
      .replace(/^#{1,6}\s+/, '')
      .replace(/^\s*[-*]\s+/, '')
      .replace(/^\s*\d+\.\s+/, '')
      .replace(/\*\*([^*]+)\*\*/g, '$1')
      .replace(/`([^`]+)`/g, '$1'))
    .filter((line) => line.trim())
    .join('. ')
    .replace(/\.{2,}/g, '.');
};

// Splits a briefing into its title, the text before the first `## ` section (intro)
// and the sections, each keeping its raw markdown for MarkdownOutput. A briefing with
// no `## ` section is `whole`: the entire document, rendered as written. Fenced code
// is skipped so a `## ` line inside it never starts a section.
const parseBriefingMarkdown = (content) => {
  if (!content) return { title: '', intro: '', sections: [], whole: '' };

  let title = '';
  let inFence = false;
  const intro = [];
  const sections = [];
  let current = null;

  for (const line of content.split('\n')) {
    if (/^\s*(```|~~~)/.test(line)) inFence = !inFence;
    if (!inFence && line.startsWith('## ')) {
      current = { title: line.slice(3).trim(), lines: [] };
      sections.push(current);
      continue;
    }
    if (!inFence && !title && !current && line.startsWith('# ')) {
      title = line.slice(2).trim();
      continue;
    }
    (current ? current.lines : intro).push(line);
  }

  if (sections.length === 0) return { title: '', intro: '', sections: [], whole: content };
  return {
    title,
    intro: intro.join('\n').trim(),
    sections: sections.map(section => ({ title: section.title, body: section.lines.join('\n').trim() })),
    whole: '',
  };
};

export default function BriefingTab() {
  const [searchParams, updateParams] = useUrlParams();
  const dateParam = searchParams.get('date');
  const selectedDate = /^\d{4}-\d{2}-\d{2}$/.test(dateParam) ? dateParam : null;
  const [expandedSections, setExpandedSections] = useState({});
  const [generation, setGeneration] = useState('idle');
  const generationPending = generation === 'pending';
  const generationInFlightRef = useRef(false);
  const userTimezone = useUserTimezone();
  const todayKey = todayKeyInTimezone(userTimezone);
  const todayKeyRef = useRef(todayKey);
  todayKeyRef.current = todayKey;

  const [generateBriefing, generatingBriefing] = useAsyncAction(async () => {
    if (generationPending || generationInFlightRef.current) return;
    generationInFlightRef.current = true;
    // Completion can arrive while the trigger request is still in flight.
    setGeneration('pending');
    try {
      await triggerCosJob(DAILY_BRIEFING_JOB, { silent: true });
      refetch();
    } catch (error) {
      setGeneration(previous => previous === 'pending' ? 'idle' : previous);
      throw error;
    } finally {
      generationInFlightRef.current = false;
    }
  });

  const handleGenerateBriefing = () => {
    if (generationPending || generatingBriefing || generationInFlightRef.current) return;
    generateBriefing();
  };

  const { data, loading, error, refetch } = useSocketResource(async () => {
    const [listResult, briefing] = await Promise.all([
      getCosBriefings({ silent: true }),
      selectedDate ? getCosBriefing(selectedDate, { silent: true }) : getCosLatestBriefing({ silent: true }),
    ]);
    return { briefings: listResult.briefings || [], briefing };
  }, {
    namespace: 'cos',
    events: BRIEFING_EVENTS,
    resourceKey: selectedDate,
    matchesEvent: payload => isDailyBriefingAgent(payload) || isBriefingSaved(payload),
  });
  const dataRef = useRef(data);
  dataRef.current = data;
  const completionCheckRef = useRef(null);
  const briefings = data?.briefings || [];
  const currentBriefing = data?.briefing;

  useEffect(() => {
    const onCompleted = agent => {
      if (!isDailyBriefingAgent(agent)) return;
      const failed = agent.result?.success === false;
      setGeneration(previous => previous === 'pending' ? (failed ? 'failed' : 'idle') : previous);
      if (failed) return;
      // A green run can still end without saving anything (the server records that on
      // the job). Remember what was loaded now; the read this event triggers settles it.
      if (!failed) completionCheckRef.current = { seen: dataRef.current };
    };
    const stopAGENTCOMPLETED = subscribeSocketEvent(AGENT_COMPLETED, onCompleted);
    return () => stopAGENTCOMPLETED();
  }, []);

  // The first read after a green completion that still finds no briefing means the run
  // saved nothing: show the same warning as a failed run instead of an unexplained empty tab.
  useEffect(() => {
    const check = completionCheckRef.current;
    if (!check || !data || data === check.seen) return;
    completionCheckRef.current = null;
    // An older briefing that is still the newest one means the run saved nothing.
    const newest = data.briefing?.date;
    if (!newest || (newest === check.seen?.briefing?.date && newest !== todayKeyRef.current)) setGeneration('failed');
  }, [data]);

  useEffect(() => {
    if (!currentBriefing) return;
    // Only today's briefing settles a run; an older one may just be the previous read.
    if (!selectedDate && currentBriefing.date === todayKeyRef.current) setGeneration('idle');
    const parsed = parseBriefingMarkdown(currentBriefing.content);
    setExpandedSections(Object.fromEntries(parsed.sections.map((_section, i) => [i, true])));
  }, [currentBriefing, selectedDate]);

  const toggleSection = (idx) => {
    setExpandedSections(prev => ({ ...prev, [idx]: !prev[idx] }));
  };

  if (loading && !currentBriefing) {
    return (
      <div className="flex items-center justify-center py-12">
        <BrailleSpinner text="Loading" />
      </div>
    );
  }

  const parsed = currentBriefing ? parseBriefingMarkdown(currentBriefing.content) : null;

  // Only the newest briefing is judged: a date chosen in the URL is a deliberate history read.
  const staleBriefing = !selectedDate && !!currentBriefing?.date && currentBriefing.date !== todayKey;
  const generationFailed = generation === 'failed' && !error && (!parsed || staleBriefing);
  const generateLabel = generationPending || generatingBriefing
    ? 'Generating today’s briefing…'
    : generationFailed ? 'Retry' : 'Generate today’s briefing';

  return (
    <div className="space-y-6">
      {/* Header with date selector */}
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div className="flex min-w-0 flex-wrap items-center gap-3">
          <Newspaper className="w-5 h-5 text-port-accent" />
          <h2 className="text-lg font-semibold text-white">Daily Briefing</h2>
          {briefings.length > 0 && (
            <select
              aria-label="Date"
              value={selectedDate || currentBriefing?.date || ''}
              onChange={(e) => updateParams({ date: e.target.value })}
              className="max-w-full bg-port-card border border-port-border rounded px-2 py-1 text-sm text-gray-300"
            >
              {briefings.map(b => (
                <option key={b.date} value={b.date}>
                  {formatWeekdayDate(b.date, { weekday: 'short', year: true })}
                </option>
              ))}
            </select>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {currentBriefing?.content && (
            <RapidReaderTrigger
              text={stripMarkdown(currentBriefing.content)}
              title={`Briefing — ${currentBriefing.date}`}
              label="Rapid Read"
            />
          )}
          <button
            type="button"
            onClick={() => refetch()}
            className="flex items-center gap-2 px-3 py-1.5 text-sm bg-port-card border border-port-border hover:border-port-accent/50 text-gray-300 rounded-lg transition-colors"
          >
            <RefreshCw size={14} />
            Refresh
          </button>
        </div>
      </div>

      {staleBriefing && (
        <Banner
          tone={generationFailed ? 'error' : 'warning'}
          size="md"
          align="center"
          actions={(
            <div className="flex flex-wrap items-center justify-end gap-3">
              <Link to="/cos/jobs" className="text-sm text-port-accent hover:underline">
                Open Daily Briefing job
              </Link>
              <button
                type="button"
                onClick={handleGenerateBriefing}
                disabled={generationPending || generatingBriefing}
                className="port-btn port-btn-primary"
              >
                {generateLabel}
              </button>
            </div>
          )}
        >
          <p>
            Latest briefing is from {formatWeekdayDate(currentBriefing.date, { weekday: 'short', year: true })}. There is no briefing for today yet.
          </p>
          {generationFailed && <p>The Daily Briefing job ended without producing a briefing.</p>}
          {generationPending && <p>Briefing generation is still in progress.</p>}
        </Banner>
      )}

      {generationFailed && !staleBriefing && (
        <p role="alert" className="rounded-lg border border-port-error/40 bg-port-card p-3 text-sm text-port-error">
          The Daily Briefing job ended without producing a briefing.
        </p>
      )}

      {!parsed && error ? (
        // Never the "No briefing yet" state: its Generate action spends a
        // provider run on a briefing that may already exist.
        <LoadFailedState
          title="Could not load the daily briefing."
          hint={error.message || 'Retry.'}
          onRetry={() => refetch()}
        />
      ) : !parsed ? (
        <div className="flex flex-col items-center">
          <EmptyState
            icon={Newspaper}
            title="No briefing yet"
            message={generationPending
              ? 'Your briefing is still being generated. You can open the Daily Briefing job to check its status.'
              : 'Generate today’s briefing now, or open the Daily Briefing job to change its schedule.'}
            actionLabel={generateLabel}
            actionDisabled={generationPending || generatingBriefing}
            onAction={handleGenerateBriefing}
          />
          <div className="-mt-10 mb-8 flex flex-col items-center gap-3">
            <p role="status" aria-live="polite" className="text-sm text-gray-400">
              {generationPending ? 'Briefing generation is still in progress.' : ''}
            </p>
            <Link to="/cos/jobs" className="text-sm text-port-accent hover:underline">
              Open Daily Briefing job
            </Link>
          </div>
        </div>
      ) : (
        <>
          {/* A failed refresh keeps the shown briefing; say it may be stale. */}
          {error && (
            <ListLoadError what="the latest briefing" error={error} onRetry={() => refetch()} />
          )}
          {parsed.whole ? (
            <div className="bg-port-card border border-port-border rounded-lg p-4">
              <MarkdownOutput content={parsed.whole} />
            </div>
          ) : (
            <>
              {/* Briefing Title */}
              {parsed.title && (
                <div className="bg-gradient-to-r from-port-accent/10 to-transparent border border-port-accent/20 rounded-lg p-4">
                  <div className="flex items-center gap-2">
                    <Calendar className="w-4 h-4 text-port-accent" />
                    <h3 className="text-base font-semibold text-white">{parsed.title}</h3>
                  </div>
                </div>
              )}

              {parsed.intro && (
                <div className="px-1">
                  <MarkdownOutput content={parsed.intro} baseLevel={2} />
                </div>
              )}

              {/* Sections */}
              {parsed.sections.map((section, idx) => {
                const SectionIcon = getSectionIcon(section.title);
                const isExpanded = expandedSections[idx] !== false;
                return (
                  <div key={idx} className="bg-port-card border border-port-border rounded-lg overflow-hidden">
                    <h3>
                      <button
                        type="button"
                        aria-expanded={isExpanded}
                        onClick={() => toggleSection(idx)}
                        className="flex items-center gap-2 w-full text-left p-3 hover:bg-port-bg/50 transition-colors"
                      >
                        {isExpanded ? <ChevronDown size={16} className="text-gray-500" /> : <ChevronRight size={16} className="text-gray-500" />}
                        <SectionIcon size={16} className="text-port-accent" />
                        <span className="font-medium text-white text-sm">{section.title}</span>
                      </button>
                    </h3>
                    {isExpanded && section.body && (
                      <div className="px-4 pb-3 pt-0">
                        <MarkdownOutput content={section.body} baseLevel={2} />
                      </div>
                    )}
                  </div>
                );
              })}
            </>
          )}

          {/* Footer */}
          <div className="text-xs text-gray-600 text-center pt-2">
            Briefing generated for {currentBriefing.date}
          </div>
        </>
      )}
    </div>
  );
}
