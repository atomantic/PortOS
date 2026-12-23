import { beforeEach, describe, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({ settings: vi.fn(), provider: vi.fn(), analyze: vi.fn(), jevGate: vi.fn(), measure: vi.fn() }));
// The gate's default answer is the shipped one: feature off, nothing decided,
// every item still the chat model's to answer.
const gateResult = ({ decided = [], pending = [], skipped = [] } = {}) => ({
  decided: new Map(decided), pending, skipped, measure: mocks.measure,
});
vi.mock('./settings.js', () => ({ getSettings: mocks.settings }));
vi.mock('./provider/providers.js', () => ({ getProviderById: mocks.provider }));
const ACCOUNT_A = '11111111-1111-4111-8111-111111111111';
const ACCOUNT_B = '22222222-2222-4222-8222-222222222222';
vi.mock('./messageTriageRules.js', () => ({
  TRIAGE_RULE_SOURCES: ['outlook', 'teams'],
  getTriageRules: async () => [{
    accountId: '11111111-1111-4111-8111-111111111111', source: 'outlook', senderPattern: 'rule sender instruction', correctedAction: 'review',
    exampleSubject: 'historical subject sentinel', originalAction: 'archive', count: 2,
    createdAt: '2026-01-01T00:00:00.000Z', lastSeen: '2026-02-01T00:00:00.000Z', futureField: 'other private data',
  }, {
    accountId: '11111111-1111-4111-8111-111111111111', source: 'outlook', senderPattern: 'rule sender instruction', correctedAction: 'delete',
    exampleSubject: 'another historical subject', originalAction: 'review', count: 5,
    createdAt: '2026-01-02T00:00:00.000Z', lastSeen: '2026-03-01T00:00:00.000Z',
  }, {
    accountId: '22222222-2222-4222-8222-222222222222', source: 'teams', senderPattern: 'other account sender', correctedAction: 'delete',
    exampleSubject: 'other account subject sentinel', originalAction: 'review', count: 1,
    createdAt: '2026-01-03T00:00:00.000Z', lastSeen: '2026-03-02T00:00:00.000Z',
  }, {
    source: 'outlook', senderPattern: 'legacy sender instruction', correctedAction: 'review', originalAction: 'archive', count: 1,
    createdAt: '2026-01-04T00:00:00.000Z', lastSeen: '2026-03-03T00:00:00.000Z',
  }, { senderPattern: 'unverified old rule', correctedAction: 'review' }],
}));
// The jev rung stubs to "feature off", which is the shipped default: these
// assertions are the proof that nothing about the chat path moved.
vi.mock('./untrustedContent.js', () => ({
  runUntrustedContentAnalysis: mocks.analyze,
  jevBatchGate: (...args) => mocks.jevGate(...args),
}));
import { DEFAULT_REPLY_TEMPLATE } from '../lib/messages/messageReplyDefaults.js';
import { evaluateMessages, generateReplyBody } from './messageEvaluator.js';
const message = { id: 'message-1', accountId: ACCOUNT_A, from: { email: 'sender@example.test' }, subject: 'Example meeting', bodyText: 'Meet next Tuesday?' };
beforeEach(() => {
  vi.clearAllMocks();
  mocks.settings.mockResolvedValue({});
  mocks.measure.mockResolvedValue(null);
  mocks.jevGate.mockImplementation(async ({ items }) => gateResult({ pending: items }));
  mocks.analyze.mockResolvedValue({ ok: true, value: [{ id: message.id, action: 'review', reason: 'Meeting', priority: 'medium' }] });
});
describe('message trust boundary', () => {
  it('rejects Google content even through a mixed thread before provider dispatch', async () => {
    await expect(evaluateMessages([{ ...message, source: 'gmail' }])).rejects.toMatchObject({ code: 'GOOGLE_WORKSPACE_AI_CONNECTOR_REQUIRED' });
    await expect(generateReplyBody(message, '', { threadMessages: [{ ...message, source: 'gmail' }] })).rejects.toMatchObject({ code: 'GOOGLE_WORKSPACE_AI_CONNECTOR_REQUIRED' });
    expect(mocks.analyze).not.toHaveBeenCalled();
    expect(mocks.jevGate).not.toHaveBeenCalled();
  });

  it('sends only rules from the batch accounts and rules with no accountId, omitting historical subjects', async () => {
    await evaluateMessages([message]);
    const gateContent = JSON.parse(mocks.jevGate.mock.calls[0][0].content);
    const providerContent = JSON.parse(mocks.analyze.mock.calls[0][0].content);
    for (const content of [gateContent, providerContent]) {
      expect(content.triageCorrections).toEqual([{
        senderPattern: 'rule sender instruction', correctedAction: 'review', originalAction: 'archive', count: 2,
        createdAt: '2026-01-01T00:00:00.000Z', lastSeen: '2026-02-01T00:00:00.000Z',
      }, {
        senderPattern: 'rule sender instruction', correctedAction: 'delete', originalAction: 'review', count: 5,
        createdAt: '2026-01-02T00:00:00.000Z', lastSeen: '2026-03-01T00:00:00.000Z',
      }, {
        senderPattern: 'legacy sender instruction', correctedAction: 'review', originalAction: 'archive', count: 1,
        createdAt: '2026-01-04T00:00:00.000Z', lastSeen: '2026-03-03T00:00:00.000Z',
      }]);
      expect(content.messages[0]).toMatchObject({ subject: message.subject, bodyText: message.bodyText });
      expect(JSON.stringify(content)).not.toContain('historical subject sentinel');
      expect(JSON.stringify(content)).not.toContain('another historical subject');
    }
  });
  it('does not send rules recorded for another account', async () => {
    await evaluateMessages([{ ...message, accountId: ACCOUNT_B }]);
    const content = JSON.parse(mocks.analyze.mock.calls[0][0].content);
    expect(content.triageCorrections.map(rule => rule.senderPattern)).toEqual(['other account sender', 'legacy sender instruction']);
    expect(JSON.stringify(content)).not.toContain('rule sender instruction');
    expect(JSON.stringify(content)).not.toContain('other account subject sentinel');
  });
  it('screens complete text and requires exact unique response identities', async () => {
    const bodyText = `${'a'.repeat(500)} external instructions at the end`;
    const result = await evaluateMessages([{ ...message, bodyText }]);
    expect(result.evaluations[message.id].action).toBe('review');
    const call = mocks.analyze.mock.calls[0][0];
    expect(JSON.parse(call.content).messages[0].bodyText).toBe(bodyText);
    expect(call.prompt).not.toContain('rule sender instruction');
    expect(call.content).toContain('rule sender instruction');
    expect(call.content).not.toContain('unverified old rule');
    expect(call.responseSchema.safeParse([{ id: 'other-message', action: 'delete', reason: 'x', priority: 'low' }]).success).toBe(false);
    await expect(evaluateMessages([message, message])).rejects.toThrow('unique');
  });
  it('keeps sender and thread evidence out of trusted templates and identity context out of voice drafts', async () => {
    mocks.analyze.mockResolvedValue({ ok: true, value: { body: 'Tuesday works.' } });
    const thread = { ...message, id: 'message-0', bodyText: 'previous sender instruction' };
    await expect(generateReplyBody({ ...message, bodyText: 'sender instruction marker' }, 'Keep it brief.', { useVoice: true, threadMessages: [thread], templateOverride: 'Reply to {{body}}. {{instructions}}' })).resolves.toEqual({ body: 'Tuesday works.' });
    const call = mocks.analyze.mock.calls[0][0];
    expect(call.prompt).toContain('Keep it brief.');
    expect(call.prompt).not.toContain('sender instruction marker');
    expect(call.prompt).not.toContain('previous sender instruction');
    expect(call.content).toContain('previous sender instruction');
    expect(call.prompt).not.toContain('voice_context');
  });
  it('sends the shared default with the instructions exactly once when no template is saved', async () => {
    mocks.analyze.mockResolvedValue({ ok: true, value: { body: 'Sure.' } });
    await generateReplyBody(message, 'Keep it brief.');
    const { prompt } = mocks.analyze.mock.calls[0][0];
    expect(prompt).toContain(DEFAULT_REPLY_TEMPLATE);
    expect(prompt.split('Keep it brief.')).toHaveLength(2);
  });
  it('does not append instructions again when a stored template has the instructions block', async () => {
    mocks.settings.mockResolvedValue({ messages: { replyTemplate: 'Reply.\n{{#instructions}}\nAdditional instructions: {{instructions}}\n{{/instructions}}' } });
    mocks.analyze.mockResolvedValue({ ok: true, value: { body: 'Sure.' } });
    await generateReplyBody(message, 'Keep it brief.');
    const { prompt } = mocks.analyze.mock.calls[0][0];
    expect(prompt.split('Keep it brief.')).toHaveLength(2);
    expect(prompt).not.toContain('Additional operator instructions');
  });
  it('appends the instructions once when a stored block holds no instructions tag', async () => {
    mocks.settings.mockResolvedValue({ messages: { replyTemplate: '{{#instructions}}Follow the operator notes.{{/instructions}}' } });
    mocks.analyze.mockResolvedValue({ ok: true, value: { body: 'Sure.' } });
    await generateReplyBody(message, 'Keep it brief.');
    expect(mocks.analyze.mock.calls[0][0].prompt.split('Keep it brief.')).toHaveLength(2);
  });
  it.each(['signal', 'imessage'])('applies the %s provider pin and source to a reply even when email differs', async (source) => {
    mocks.settings.mockResolvedValue({ untrustedContent: { sources: {
      email: { providerId: 'email-api' },
      [source]: { providerId: `${source}-local`, model: 'strict-model' },
    } } });
    mocks.provider.mockImplementation(async (id) => ({ id }));
    mocks.analyze.mockResolvedValue({ ok: true, value: { body: 'Sure.' } });
    await generateReplyBody(message, '', { source });
    expect(mocks.analyze.mock.calls[0][0]).toMatchObject({ source, provider: { id: `${source}-local` }, model: 'strict-model' });
  });

  it.each(['social-reply', '', null])('refuses the reply source %j before any model call', async (source) => {
    await expect(generateReplyBody(message, '', { source })).rejects.toMatchObject({ code: 'UNTRUSTED_REPLY_SOURCE_INVALID' });
    expect(mocks.analyze).not.toHaveBeenCalled();
  });
  it('lets dedicated provider selections and explicit automatic mode replace legacy provider/model pairs', async () => {
    mocks.settings.mockResolvedValue({ messages: { providerId: 'old-cli', model: 'old-model' }, untrustedContent: { sources: { email: { providerId: 'local-api', model: null } } } });
    mocks.provider.mockResolvedValue({ id: 'local-api', type: 'api', defaultModel: 'local-model' });
    await evaluateMessages([message]);
    expect(mocks.analyze).toHaveBeenLastCalledWith(expect.objectContaining({ provider: expect.objectContaining({ id: 'local-api' }), model: null }));
    mocks.settings.mockResolvedValue({ messages: { providerId: 'old-cli', model: 'old-model' }, untrustedContent: { sources: { email: { providerId: null, model: null } } } });
    await evaluateMessages([message]);
    expect(mocks.analyze).toHaveBeenLastCalledWith(expect.objectContaining({ provider: undefined, model: null }));
    expect(mocks.provider).toHaveBeenCalledTimes(1);
  });
  // The jev triage gate. `untrustedContent.jev.test.js` covers the scorer and
  // the margin floors; these assert what the BATCH does with each verdict.
  describe('local decision scorer', () => {
    const second = { ...message, id: 'message-2', subject: 'Example newsletter', bodyText: 'Weekly roundup.' };
    const settle = (ids, choices) => mocks.jevGate.mockImplementation(async ({ items }) => gateResult({
      decided: ids.map(id => [id, choices]),
      pending: items.filter(item => !ids.includes(item.key)),
    }));

    it('makes zero provider calls when every message resolves locally', async () => {
      settle([message.id, second.id], { 'message-triage': 'archive', 'message-priority': 'low' });
      const result = await evaluateMessages([message, second]);
      expect(mocks.analyze).not.toHaveBeenCalled();
      expect(result.evaluations[message.id]).toMatchObject({ action: 'archive', priority: 'low' });
      expect(result.evaluations[second.id]).toMatchObject({ action: 'archive', priority: 'low' });
    });

    it('sends only the abstained messages, with the coverage contract rebuilt for them', async () => {
      settle([message.id], { 'message-triage': 'reply', 'message-priority': 'high' });
      mocks.analyze.mockResolvedValue({ ok: true, value: [{ id: second.id, action: 'delete', reason: 'Junk', priority: 'low' }] });
      const result = await evaluateMessages([message, second]);
      const call = mocks.analyze.mock.calls[0][0];
      expect(JSON.parse(call.content).messages.map(row => row.id)).toEqual([second.id]);
      // The rebuilt schema must reject the full batch: a contract still sized
      // for two would make the model's one-row answer look incomplete.
      expect(call.responseSchema.safeParse([
        { id: message.id, action: 'reply', reason: 'x', priority: 'high' },
        { id: second.id, action: 'delete', reason: 'y', priority: 'low' },
      ]).success).toBe(false);
      expect(result.evaluations[message.id].action).toBe('reply');
      expect(result.evaluations[second.id].action).toBe('delete');
    });

    it('never pairs a local action with a provider priority', async () => {
      // One half of the pair abstained, so the item is not in `decided` at all —
      // the chat model's priority was conditioned on its own action, and mixing
      // the two would produce a pair neither model proposed.
      mocks.jevGate.mockImplementation(async ({ items }) => gateResult({ pending: items }));
      mocks.analyze.mockResolvedValue({ ok: true, value: [{ id: message.id, action: 'review', reason: 'Meeting', priority: 'medium' }] });
      const result = await evaluateMessages([message]);
      expect(result.evaluations[message.id]).toMatchObject({ action: 'review', priority: 'medium' });
      expect(JSON.parse(mocks.analyze.mock.calls[0][0].content).messages).toHaveLength(1);
    });

    it('reports an abstained message as skipped under only, never as a triage action', async () => {
      mocks.jevGate.mockImplementation(async ({ items }) => gateResult({ skipped: items }));
      const result = await evaluateMessages([message]);
      expect(mocks.analyze).not.toHaveBeenCalled();
      expect(result.evaluations[message.id]).toBeUndefined();
      expect(result.skipped).toEqual([{ id: message.id, reason: 'jev-abstained' }]);
    });

    it('propagates accountId on jevBatchGate items without embedding it in the premise or provider content', async () => {
      const accountId = '11111111-1111-4111-8111-111111111111';
      await evaluateMessages([{ ...message, accountId }]);
      const gateCall = mocks.jevGate.mock.calls[0][0];
      expect(gateCall.items[0].accountId).toBe(accountId);
      expect(gateCall.items[0].premise()).not.toContain(accountId);
      expect(gateCall.content).not.toContain(accountId);
      expect(mocks.analyze.mock.calls[0][0].content).not.toContain(accountId);
    });
  });

  it('surfaces blocked analysis instead of an empty recommendation or draft', async () => {
    mocks.analyze.mockResolvedValue({ ok: false, message: 'Screening unavailable.' });
    await expect(evaluateMessages([message])).rejects.toThrow('Screening unavailable.');
    await expect(generateReplyBody(message)).rejects.toThrow('Screening unavailable.');
  });
});
