import { describe, it, expect } from 'vitest';
import { parseUsageOutput } from './claudeCodeUsage.js';

// Real `echo "/usage" | claude -p` output captured from a subscription install.
const SAMPLE = `You are currently using your subscription to power your Claude Code usage

Current session: 4% used · resets Jul 7 at 2:59am (America/Los_Angeles)
Current week (all models): 94% used · resets Jul 7 at 1:59pm (America/Los_Angeles)
Current week (Fable): 76% used · resets Jul 7 at 1:59pm (America/Los_Angeles)

What's contributing to your limits usage?
Approximate, based on local sessions on this machine — does not include other devices or claude.ai. Behaviors are independent characteristics, not a breakdown.

Last 24h · 1700 requests · 18 sessions
  76% of your usage came from subagent-heavy sessions
  70% of your usage was at >150k context
  Top skills: /do:pr 9%, /simplify 3%
  Top subagents: general-purpose 15%
  Top plugins: do 15%, superpowers 8%

Last 7d · 17034 requests · 125 sessions
  85% of your usage came from subagent-heavy sessions
  Top plugins: do 22%, superpowers 5%`;

describe('parseUsageOutput', () => {
  // The CLI states no year, so every reset resolves against a `now` — pin it so
  // the ISO assertions below don't drift with the wall clock.
  const now = Date.parse('2026-07-06T12:00:00.000Z');

  it('detects a subscription plan', () => {
    expect(parseUsageOutput(SAMPLE).plan).toBe('subscription');
  });

  it('parses each limit line with percent, remaining, an ISO reset and the stated timezone', () => {
    const { limits } = parseUsageOutput(SAMPLE, { now });
    expect(limits).toHaveLength(3);

    expect(limits[0]).toMatchObject({
      key: 'session',
      label: 'Current session',
      scope: 'session',
      model: null,
      percentUsed: 4,
      percentRemaining: 96,
      // `Jul 7 at 2:59am (America/Los_Angeles)` → normalized at the adapter, so
      // the Usage page localizes it instead of printing the CLI's own wording.
      resetsAt: '2026-07-07T09:59:00.000Z',
      timezone: 'America/Los_Angeles',
    });

    expect(limits[1]).toMatchObject({
      key: 'week:all-models',
      scope: 'week',
      model: 'all models',
      percentUsed: 94,
      percentRemaining: 6,
    });

    expect(limits[2]).toMatchObject({
      key: 'week:fable',
      model: 'Fable',
      percentUsed: 76,
      percentRemaining: 24,
    });
  });

  it('keeps the all-models window when the CLI includes its day counter', () => {
    const reading = `Current week (all models): 1% used · day 4 of 7 · resets Jul 7 at 1pm (America/Los_Angeles)
Current week (Fable): 2% used · resets Jul 7 at 1pm (America/Los_Angeles)`;
    const { limits } = parseUsageOutput(reading, { now });
    expect(limits).toMatchObject([
      { key: 'week:all-models', percentUsed: 1, percentRemaining: 99, resetsAt: '2026-07-07T20:00:00.000Z' },
      { key: 'week:fable', percentUsed: 2, percentRemaining: 98, resetsAt: '2026-07-07T20:00:00.000Z' },
    ]);
  });

  it.each(['2h 15m of 5h', '45m of 5h', '4h of 5h'])('keeps an exhausted session with an elapsed counter (%s)', counter => {
    const reading = `You are currently using your subscription to power your Claude Code usage
Current session: 100% used · ${counter} · resets Jul 6 at 8pm (America/Los_Angeles)
Current week (all models): 23% used · day 4 of 7 · resets Jul 7 at 1pm (America/Los_Angeles)
Current week (Fable): 8% used · resets Jul 7 at 1pm (America/Los_Angeles)`;
    const { limits } = parseUsageOutput(reading, { now });
    expect(limits).toMatchObject([
      { key: 'session', label: 'Current session', percentUsed: 100, percentRemaining: 0, resetsAt: '2026-07-07T03:00:00.000Z', timezone: 'America/Los_Angeles' },
      { key: 'week:all-models', percentUsed: 23, percentRemaining: 77, resetsAt: '2026-07-07T20:00:00.000Z' },
      { key: 'week:fable', percentUsed: 8, percentRemaining: 92, resetsAt: '2026-07-07T20:00:00.000Z' },
    ]);
  });

  it('does not invent a missing session window or reset from elapsed text', () => {
    const noSession = parseUsageOutput('Current week (all models): 23% used · day 4 of 7', { now });
    expect(noSession.limits.map(limit => limit.key)).toEqual(['week:all-models']);
    const elapsedOnly = parseUsageOutput('Current session: 0% used · 0m of 5h', { now });
    expect(elapsedOnly.limits).toMatchObject([{ key: 'session', percentUsed: 0, percentRemaining: 100, resetsAt: null }]);
  });

  it('parses activity blocks with comma-separated counts and detail notes', () => {
    const { activity } = parseUsageOutput(SAMPLE);
    expect(activity).toHaveLength(2);

    expect(activity[0]).toMatchObject({ period: 'Last 24h', requests: 1700, sessions: 18 });
    expect(activity[0].notes).toContain('76% of your usage came from subagent-heavy sessions');
    expect(activity[0].notes).toContain('Top plugins: do 15%, superpowers 8%');

    expect(activity[1]).toMatchObject({ period: 'Last 7d', requests: 17034, sessions: 125 });
    // The blank line before "Last 7d" must close the previous block — its notes
    // must not leak into the 24h block.
    expect(activity[0].notes).not.toContain('Top plugins: do 22%, superpowers 5%');
  });

  it('flags the approximate/local-only disclaimer', () => {
    expect(parseUsageOutput(SAMPLE).approximate).toBe(true);
  });

  it('preserves the raw text for display', () => {
    expect(parseUsageOutput(SAMPLE).raw).toContain('Current session: 4% used');
  });

  it('strips ANSI escape codes before parsing', () => {
    const withAnsi = '[1mCurrent session:[0m 12% used · resets Jul 7 at 2:59am (America/Los_Angeles)';
    const { limits } = parseUsageOutput(withAnsi);
    expect(limits[0]).toMatchObject({ percentUsed: 12, percentRemaining: 88 });
  });

  it('degrades gracefully on empty or unrecognized output', () => {
    const empty = parseUsageOutput('');
    expect(empty).toMatchObject({ plan: 'unknown', limits: [], activity: [], approximate: false });

    const junk = parseUsageOutput('some unrelated CLI banner\nnothing useful here');
    expect(junk.limits).toEqual([]);
    expect(junk.activity).toEqual([]);
  });

  it('handles a limit line with no reset clause', () => {
    const { limits } = parseUsageOutput('Current session: 50% used');
    expect(limits[0]).toMatchObject({ percentUsed: 50, resetsAt: null, timezone: null });
  });

  it('resolves a reset with no (timezone) suffix against the zone the caller passes', () => {
    const { limits } = parseUsageOutput('Current session: 10% used · resets Jul 7 at 2pm', { now, timezone: 'UTC' });
    expect(limits[0]).toMatchObject({ resetsAt: '2026-07-07T14:00:00.000Z', timezone: null });
  });

  it('emits a null reset when the CLI states one this parser cannot read', () => {
    const { limits } = parseUsageOutput('Current session: 10% used · resets whenever', { now });
    expect(limits[0]).toMatchObject({ percentUsed: 10, resetsAt: null });
  });

  it('detects an API (pay-as-you-go) plan', () => {
    expect(parseUsageOutput('You are using the Claude API (pay as you go) for usage').plan).toBe('api');
  });
});
