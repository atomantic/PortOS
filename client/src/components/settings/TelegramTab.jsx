import { useState, useId } from 'react';
import { Save, Eye, EyeOff, Trash2, Send, Check } from '../icons';
import toast from '../ui/Toast';
import BrailleSpinner from '../BrailleSpinner';
import ConfirmButtonPair from '../ui/ConfirmButtonPair';
import ListLoadError from '../ui/ListLoadError';
import UnsavedChangesConfirm from '../ui/UnsavedChangesConfirm';
import useSettingsSlice from '../../hooks/useSettingsSlice';
import {
  getSettings,
  getTelegramStatus,
  updateTelegramConfig,
  deleteTelegramConfig,
  testTelegram,
  updateTelegramForwardTypes,
  updateTelegramMethod,
} from '../../services/apiSystem.js';
import { failureMessage } from '../messages/failureMessage';

// Settings plus the live status. A failed status read is not a failed load (the tab then shows the
// not-connected state); a failed settings read is.
const loadTelegram = async () => {
  const [settings, status] = await Promise.all([
    getSettings({ silent: true }),
    getTelegramStatus({ silent: true }).catch(() => null),
  ]);
  return { settings, status };
};

// The bot token is write-only: it is never loaded, so the field starts empty and is cleared after a save.
const readTelegram = ({ settings, status }) => ({
  token: '',
  chatId: status ? String(settings?.telegram?.chatId ?? '') : '',
});

export function TelegramTab() {
  const botTokenId = useId();
  const chatIdId = useId();
  const [method, setMethod] = useState('manual');
  const [switching, setSwitching] = useState(false);
  const [tgShowToken, setTgShowToken] = useState(false);
  const [tgStatus, setTgStatus] = useState(null);
  const [tgTesting, setTgTesting] = useState(false);
  const [tgDisconnecting, setTgDisconnecting] = useState(false);
  const [confirmDisconnect, setConfirmDisconnect] = useState(false);
  const [forwardTypesSaving, setForwardTypesSaving] = useState(false);
  const [tgForwardTypes, setTgForwardTypes] = useState([]);
  const [availableForwardTypes, setAvailableForwardTypes] = useState(null);

  const testHintId = useId();
  const { values, saved, isDirty, set, state, loadError, retry, save, saving: tgSaving, discard, guard, markFieldsSaved } = useSettingsSlice({
    read: readTelegram,
    initial: { token: '', chatId: '' },
    load: loadTelegram,
    onLoaded: ({ settings, status }) => {
      setTgForwardTypes(status?.forwardTypes || settings?.telegram?.forwardTypes || []);
      if (status) {
        setTgStatus(status);
        setMethod(status.method || 'manual');
        setAvailableForwardTypes(Array.isArray(status.availableForwardTypes) ? status.availableForwardTypes : null);
      }
    },
    // The telegram endpoint, not the settings write, owns the token and chat ID.
    send: ({ token, chatId }) => updateTelegramConfig({ token, chatId }, { silent: true }),
    write: ({ token, chatId }) => {
      if (!token && !tgStatus?.hasToken) throw new Error('Bot token is required');
      return { token, chatId };
    },
    // The server retains the existing chat ID when the submitted field is blank.
    normalize: (submitted) => ({ token: '', chatId: submitted.chatId || saved.chatId }),
    successMessage: (_body, submitted) => ((submitted.chatId || saved.chatId)
      ? 'Telegram connected — check your chat for a test message'
      : 'Bot connected — now message your bot /start to get your Chat ID'),
    failureLabel: 'Failed to configure Telegram',
    guardUnsaved: true,
  });
  const { token: tgToken, chatId: tgChatId } = values;
  const configBusy = tgTesting || tgSaving || tgDisconnecting || switching;
  const forwardTypesDisabled = forwardTypesSaving || switching || tgDisconnecting || confirmDisconnect;

  const handleMethodChange = async (newMethod) => {
    setSwitching(true);
    try {
      const status = await updateTelegramMethod(newMethod, { silent: true });
      setMethod(newMethod);
      setConfirmDisconnect(false);
      setTgStatus(status);
      toast.success(newMethod === 'mcp-bridge'
        ? 'Switched to Claude MCP Bridge'
        : 'Switched to Manual Bot');
    } catch (err) {
      toast.error(err.message || 'Failed to switch method');
    } finally {
      setSwitching(false);
    }
  };

  const handleTelegramSave = () => save({ onSaved: setTgStatus });

  const handleTelegramTest = async () => {
    setTgTesting(true);
    try {
      await testTelegram(undefined, { silent: true });
      toast.success('Test message sent');
    } catch (err) {
      toast.error(err.message || 'Failed to send test message');
    } finally {
      setTgTesting(false);
    }
  };

  const handleTelegramDisconnect = async () => {
    setTgDisconnecting(true);
    try {
      await deleteTelegramConfig({ silent: true });
      setTgStatus(null);
      // Nothing is stored any more: both the fields and the saved baseline go back to empty.
      set('token', '');
      set('chatId', '');
      markFieldsSaved({ token: '', chatId: '' });
      setConfirmDisconnect(false);
      setTgForwardTypes([]);
      toast.success('Telegram disconnected');
    } catch (err) {
      toast.error(err.message || 'Failed to disconnect');
    } finally {
      setTgDisconnecting(false);
    }
  };

  const toggleForwardType = async (type) => {
    if (forwardTypesDisabled) return;
    const previous = tgForwardTypes;
    const updated = previous.includes(type)
      ? previous.filter(t => t !== type)
      : [...previous, type];
    setForwardTypesSaving(true);
    setTgForwardTypes(updated);
    try {
      await updateTelegramForwardTypes(updated, { silent: true });
    } catch (err) {
      setTgForwardTypes(previous);
      toast.error(failureMessage('Could not update forward types', err));
    } finally {
      setForwardTypesSaving(false);
    }
  };

  if (state === 'loading') {
    return <BrailleSpinner text="Loading Telegram settings" />;
  }

  if (state === 'load-failed') {
    return <ListLoadError what="Telegram settings" error={loadError} onRetry={retry} />;
  }

  return (
    <div className="space-y-4">
      <UnsavedChangesConfirm
        guard={guard}
        when={!tgSaving}
        question="Discard your unsaved Telegram settings?"
        label="Discard unsaved Telegram settings"
        onDiscard={() => { discard(); guard.proceed(); }}
      />
      {/* Method Selector */}
      <div className="bg-port-card border border-port-border rounded-xl p-4 sm:p-6 space-y-4">
        <p className="block text-sm text-gray-400">Integration Method</p>
        <div role="group" aria-label="Integration Method" className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <button
            type="button"
            aria-pressed={method === 'manual'}
            onClick={() => method !== 'manual' && handleMethodChange('manual')}
            disabled={configBusy || forwardTypesDisabled}
            className={`p-4 rounded-lg border text-left transition-colors ${
              method === 'manual'
                ? 'border-port-accent bg-port-accent/10'
                : 'border-port-border bg-port-bg hover:border-port-accent/50'
            }`}
          >
            <div className="flex items-center gap-2 text-sm font-medium text-white">
              Manual Bot
              {method === 'manual' && <Check className="w-4 h-4 shrink-0" aria-hidden="true" />}
            </div>
            <div className="text-xs text-gray-500 mt-1">
              Self-hosted polling bot with /status, /goals, /checkin, /agents, /help commands. Requires bot token and chat ID.
            </div>
          </button>
          <button
            type="button"
            aria-pressed={method === 'mcp-bridge'}
            onClick={() => method !== 'mcp-bridge' && handleMethodChange('mcp-bridge')}
            disabled={configBusy || forwardTypesDisabled}
            className={`p-4 rounded-lg border text-left transition-colors ${
              method === 'mcp-bridge'
                ? 'border-port-accent bg-port-accent/10'
                : 'border-port-border bg-port-bg hover:border-port-accent/50'
            }`}
          >
            <div className="flex items-center gap-2 text-sm font-medium text-white">
              Claude MCP Bridge
              {method === 'mcp-bridge' && <Check className="w-4 h-4 shrink-0" aria-hidden="true" />}
            </div>
            <div className="text-xs text-gray-500 mt-1">
              Uses Claude Code&apos;s Telegram plugin. Natural language inbound, PortOS notifications outbound.
            </div>
          </button>
        </div>
        {switching && <BrailleSpinner text="Switching..." />}
      </div>

      {/* Method-specific config */}
      {method === 'manual' ? (
        <div className="bg-port-card border border-port-border rounded-xl p-4 sm:p-6 space-y-5">
          {(tgStatus?.connected || (tgStatus && !tgStatus.connected && tgStatus.hasToken)) && (
            <div className="text-sm">
              {tgStatus?.connected && (
                <span className="flex items-center gap-2 text-port-success break-all">
                  <span className="w-2 h-2 rounded-full bg-port-success shrink-0" />
                  @{tgStatus.botUsername}
                </span>
              )}
              {tgStatus && !tgStatus.connected && tgStatus.hasToken && (
                <span className="flex items-center gap-2 text-port-error">
                  <span className="w-2 h-2 rounded-full bg-port-error shrink-0" />
                  Disconnected
                </span>
              )}
            </div>
          )}

          <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,18rem),28rem))] gap-4">
            <div className="space-y-1">
              <label htmlFor={botTokenId} className="block text-sm text-gray-400">Bot Token</label>
              <div className="flex gap-2">
                <input
                  id={botTokenId}
                  type={tgShowToken ? 'text' : 'password'}
                  value={tgToken}
                  onChange={e => set('token', e.target.value)}
                  className="flex-1 min-w-0 bg-port-bg border border-port-border rounded-lg px-3 py-2 text-sm text-white focus:outline-none focus:border-port-accent"
                  placeholder={tgStatus?.hasToken ? '••••••••••• (configured)' : 'Paste bot token from @BotFather'}
                />
                <button
                  onClick={() => setTgShowToken(!tgShowToken)}
                  aria-label={tgShowToken ? 'Hide bot token' : 'Show bot token'}
                  className="pointer-coarse:min-h-11 pointer-coarse:min-w-11 inline-flex items-center justify-center min-w-[40px] min-h-[40px] px-3 py-2 bg-port-border hover:bg-port-border/70 text-white rounded-lg transition-colors shrink-0"
                >
                  {tgShowToken ? <EyeOff size={16} /> : <Eye size={16} />}
                </button>
              </div>
            </div>

            <div className="space-y-1">
              <label htmlFor={chatIdId} className="block text-sm text-gray-400">Chat ID</label>
              <input
                id={chatIdId}
                type="text"
                value={tgChatId}
                onChange={e => set('chatId', e.target.value)}
                className="w-full bg-port-bg border border-port-border rounded-lg px-3 py-2 text-sm text-white focus:outline-none focus:border-port-accent"
                placeholder="Message your bot /start to get your chat ID"
              />
            </div>
          </div>

          <p className="text-xs text-gray-500">
            1. Message <code>@BotFather</code> on Telegram, send <code>/newbot</code>, copy the token, paste above, click Save.
            2. Message your bot <code>/start</code> — it will reply with your Chat ID.
            3. Paste the Chat ID above and click Save & Test.
          </p>

          <div className="flex flex-wrap items-center gap-2 sm:gap-3">
            <button
              onClick={handleTelegramSave}
              disabled={configBusy || confirmDisconnect || (!tgToken && !tgStatus?.hasToken)}
              className="inline-flex items-center justify-center gap-2 min-h-[40px] px-4 py-2 bg-port-accent hover:bg-port-accent/80 text-white text-sm font-medium rounded-lg transition-colors disabled:opacity-50"
            >
              {tgSaving ? <BrailleSpinner /> : <Save size={16} />}
              {tgStatus?.connected && tgChatId ? 'Save & Test' : 'Save'}
            </button>
            {tgStatus?.connected && (
              <button
                onClick={handleTelegramTest}
                disabled={configBusy || isDirty || confirmDisconnect}
                aria-describedby={isDirty ? testHintId : undefined}
                className="inline-flex items-center justify-center gap-2 min-h-[40px] px-4 py-2 bg-port-border hover:bg-port-border/70 text-white text-sm font-medium rounded-lg transition-colors disabled:opacity-50"
              >
                {tgTesting ? <BrailleSpinner /> : <Send size={16} />}
                Send Test
              </button>
            )}
            {(tgStatus?.hasToken || tgStatus?.hasChatId) && (
              confirmDisconnect ? (
                <ConfirmButtonPair
                  prompt="Disconnect Telegram?"
                  confirmText="Disconnect"
                  confirmIcon={Trash2}
                  onConfirm={handleTelegramDisconnect}
                  onCancel={() => setConfirmDisconnect(false)}
                  busy={tgDisconnecting}
                  busyText="Disconnecting…"
                />
              ) : (
                <button
                  onClick={() => setConfirmDisconnect(true)}
                  disabled={configBusy || forwardTypesSaving}
                  className="inline-flex items-center justify-center gap-2 min-h-[40px] px-4 py-2 bg-port-error/20 hover:bg-port-error/30 text-port-error text-sm font-medium rounded-lg transition-colors disabled:opacity-50"
                >
                  <Trash2 size={16} />
                  Disconnect
                </button>
              )
            )}
          </div>
          {tgStatus?.connected && isDirty && (
            <p id={testHintId} className="text-sm text-gray-400">Save your Telegram changes before sending a test message.</p>
          )}
        </div>
      ) : (
        <div className="bg-port-card border border-port-border rounded-xl p-4 sm:p-6 space-y-5">
          <div className="flex items-center justify-between">
            <div className="text-sm">
              {tgStatus?.connected ? (
                <span className="flex items-center gap-2 text-port-success">
                  <span className="w-2 h-2 rounded-full bg-port-success" />
                  @{tgStatus.botUsername}{tgStatus.hasChatId ? ' → chat configured' : ''}
                </span>
              ) : (
                <span className="flex items-center gap-2 text-port-warning">
                  <span className="w-2 h-2 rounded-full bg-port-warning" />
                  Not connected
                </span>
              )}
            </div>
          </div>

          <div className="text-xs text-gray-500 space-y-2">
            <p>
              The MCP Bridge reads config from Claude Code&apos;s Telegram plugin at <code>~/.claude/channels/telegram/</code>.
              Bot token comes from <code>.env</code>, chat ID from the first entry in <code>access.json</code> allowlist.
            </p>
            <p>
              <b>Outbound:</b> PortOS sends notifications via direct Telegram Bot API calls (no polling conflict).
            </p>
            <p>
              <b>Inbound:</b> Messages are handled by Claude Code via the MCP plugin — natural language instead of rigid commands.
            </p>
            {!tgStatus?.connected && (
              <p className="text-port-warning">
                Set up the Claude Code Telegram plugin first: run <code>/telegram:configure</code> in Claude Code, then <code>/telegram:access pair &lt;code&gt;</code> to approve your chat.
              </p>
            )}
          </div>

          {tgStatus?.connected && (
            <div className="flex items-center gap-3">
              <button
                onClick={handleTelegramTest}
                disabled={configBusy}
                className="flex items-center gap-2 px-4 py-2 bg-port-accent hover:bg-port-accent/80 text-white text-sm font-medium rounded-lg transition-colors disabled:opacity-50"
              >
                {tgTesting ? <BrailleSpinner /> : <Send size={16} />}
                Send Test
              </button>
            </div>
          )}
        </div>
      )}

      {/* Forward types (shared between both methods) */}
      {(tgStatus?.connected || availableForwardTypes === null) && (
        <div className="bg-port-card border border-port-border rounded-xl p-4 sm:p-6 space-y-2">
          <p className="block text-sm text-gray-400">Forward Notification Types</p>
          {availableForwardTypes === null ? (
            <p role="status" className="text-sm text-gray-400">Notification choices unavailable. Saved forwarding selections are unchanged. Reload to try again.</p>
          ) : (
            <p className="text-xs text-gray-500">When all are unchecked, all types are forwarded</p>
          )}
          <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
            {(availableForwardTypes || []).map(({ key, label }) => (
              <label key={key} className="flex items-center gap-2 text-sm text-gray-300 cursor-pointer">
                <input
                  type="checkbox"
                  checked={tgForwardTypes.includes(key)}
                  disabled={forwardTypesDisabled}
                  onChange={() => toggleForwardType(key)}
                  className="rounded border-port-border bg-port-bg text-port-accent focus:ring-port-accent"
                />
                {label}
              </label>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

export default TelegramTab;
