import { PORTOS_APP_ID } from '../../../services/apiCore';
import { NON_PM2_TYPES } from '../constants';
import { PROCESS_COPY } from '../../../../../server/lib/ui/copyGlossary.js';

export default function CommandsTab({ app, formData, setFormData }) {
  const showPm2Commands = !formData.lifecycleEnabled && !NON_PM2_TYPES.has(app.type);

  return (
    <div className="space-y-4">
      {app.id !== PORTOS_APP_ID && !app.pm2ProcessNames?.includes('eidoverse-worlds') && (
        <div className="space-y-3 rounded-lg border border-port-border p-3">
          <label htmlFor="edit-app-lifecycle-mode" className="block text-sm text-port-text">Runtime control</label>
          <select
            id="edit-app-lifecycle-mode"
            value={formData.lifecycleEnabled ? 'commands' : 'default'}
            onChange={event => setFormData({ ...formData, lifecycleEnabled: event.target.value === 'commands' })}
            className="w-full rounded border border-port-border bg-port-bg px-3 py-2 text-port-text"
          >
            <option value="default">Default for this app</option>
            <option value="commands">Use the app’s own commands</option>
          </select>
          {formData.lifecycleEnabled && <>
            <p className="text-xs text-port-text-muted">Use existing package scripts, Docker Compose, or a named user service. Commands run from the checkout and must finish after handing off to the app’s supervisor. PortOS doesn’t edit the app or install a wrapper.</p>
            {[
              ['lifecycleStart', 'Start command', 'npm start', 'text'],
              ['lifecycleStop', 'Stop command', 'npm stop', 'text'],
              ['lifecycleRestart', 'Restart command', 'npm restart', 'text'],
              ['lifecyclePort', 'Local status port', '3000', 'number'],
              ['lifecycleUrl', 'Launch URL (optional)', 'https://app.example.com/', 'url']
            ].map(([key, label, placeholder, type]) => (
              <div key={key}>
                <label htmlFor={`edit-app-${key}`} className="mb-1 block text-sm text-port-text-muted">{label}</label>
                <input
                  id={`edit-app-${key}`}
                  value={formData[key]}
                  type={type}
                  placeholder={placeholder}
                  onChange={event => setFormData({ ...formData, [key]: event.target.value })}
                  className="w-full rounded border border-port-border bg-port-bg px-3 py-2 font-mono text-sm text-port-text"
                />
              </div>
            ))}
            <p className="text-xs text-port-text-muted">The local port confirms a listener without calling an application endpoint. Launch opens the app’s normal URL directly.</p>
          </>}
        </div>
      )}
      {showPm2Commands && (
        <div>
          <label htmlFor="edit-app-start-commands" className="block text-sm text-port-text-muted mb-1">Start Commands (one per line)</label>
          <textarea
            id="edit-app-start-commands"
            value={formData.startCommands}
            onChange={e => setFormData({ ...formData, startCommands: e.target.value })}
            className="w-full px-3 py-2 bg-port-bg border border-port-border rounded-lg text-port-text focus:border-port-accent focus:outline-hidden font-mono text-sm"
            rows={2}
          />
        </div>
      )}
      <div>
        <label htmlFor="edit-app-update-command" className="block text-sm text-port-text-muted mb-1">Update Command</label>
        <input
          id="edit-app-update-command"
          type="text"
          value={formData.updateCommand}
          onChange={e => setFormData({ ...formData, updateCommand: e.target.value })}
          className="w-full px-3 py-2 bg-port-bg border border-port-border rounded-lg text-port-text focus:border-port-accent focus:outline-hidden font-mono text-sm"
          placeholder="npm run update"
        />
        <p className="text-xs text-port-text-muted mt-1">
          Optional. Updates pull the repository, run this when set, and restart only if the app was running.{!formData.lifecycleEnabled && <> Node apps can instead define a <code>portos:update</code> package script.</>}
        </p>
      </div>

      <div>
        <label htmlFor="edit-app-build-command" className="block text-sm text-port-text-muted mb-1">Build Command</label>
        <input
          id="edit-app-build-command"
          type="text"
          value={formData.buildCommand}
          onChange={e => setFormData({ ...formData, buildCommand: e.target.value })}
          className="w-full px-3 py-2 bg-port-bg border border-port-border rounded-lg text-port-text focus:border-port-accent focus:outline-hidden font-mono text-sm"
          placeholder="npm run build"
        />
      </div>

      {showPm2Commands && (
        <div>
          <label htmlFor="edit-app-pm2-names" className="block text-sm text-port-text-muted mb-1">{PROCESS_COPY.processNames}</label>
          <input
            id="edit-app-pm2-names"
            type="text"
            value={formData.pm2ProcessNames}
            onChange={e => setFormData({ ...formData, pm2ProcessNames: e.target.value })}
            className="w-full px-3 py-2 bg-port-bg border border-port-border rounded-lg text-port-text focus:border-port-accent focus:outline-hidden"
          />
        </div>
      )}

      {!formData.lifecycleEnabled && (
        <div className="bg-port-bg/50 border border-port-border rounded-lg p-3 space-y-3">
          <label htmlFor="edit-app-native-enabled" className="flex items-center gap-2 cursor-pointer">
            <input
              id="edit-app-native-enabled"
              type="checkbox"
              checked={formData.nativeLaunchEnabled}
              onChange={e => setFormData(prev => ({ ...prev, nativeLaunchEnabled: e.target.checked }))}
              className="rounded border-port-border bg-port-bg text-port-accent focus:ring-port-accent"
            />
            <span className="text-sm text-port-text">Separate native launch action</span>
          </label>
          <p className="text-xs text-port-text-muted">
            Adds a button beside the standard web Launch. The native process runs once and stays stopped when its window closes.
          </p>
          {formData.nativeLaunchEnabled && (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label htmlFor="edit-app-native-label" className="block text-sm text-port-text-muted mb-1">Button Label</label>
                <input
                  id="edit-app-native-label"
                  type="text"
                  value={formData.nativeLaunchLabel}
                  onChange={e => setFormData(prev => ({ ...prev, nativeLaunchLabel: e.target.value }))}
                  className="w-full px-3 py-2 bg-port-bg border border-port-border rounded-lg text-port-text focus:border-port-accent focus:outline-hidden"
                  placeholder="Godot"
                  required
                />
              </div>
              <div>
                <label htmlFor="edit-app-native-process" className="block text-sm text-port-text-muted mb-1">{PROCESS_COPY.processName}</label>
                <input
                  id="edit-app-native-process"
                  type="text"
                  value={formData.nativeLaunchProcessName}
                  onChange={e => setFormData(prev => ({ ...prev, nativeLaunchProcessName: e.target.value }))}
                  className="w-full px-3 py-2 bg-port-bg border border-port-border rounded-lg text-port-text focus:border-port-accent focus:outline-hidden"
                  placeholder="my-app-game"
                  required
                />
              </div>
              <div className="sm:col-span-2">
                <label htmlFor="edit-app-native-command" className="block text-sm text-port-text-muted mb-1">Native Launch Command</label>
                <input
                  id="edit-app-native-command"
                  type="text"
                  value={formData.nativeLaunchCommand}
                  onChange={e => setFormData(prev => ({ ...prev, nativeLaunchCommand: e.target.value }))}
                  className="w-full px-3 py-2 bg-port-bg border border-port-border rounded-lg text-port-text focus:border-port-accent focus:outline-hidden font-mono text-sm"
                  placeholder="./scripts/game run"
                  required
                />
              </div>
            </div>
          )}
        </div>
      )}
      <div>
        <label htmlFor="edit-app-editor-command" className="block text-sm text-port-text-muted mb-1">Editor Command</label>
        <input
          id="edit-app-editor-command"
          type="text"
          value={formData.editorCommand}
          onChange={e => setFormData({ ...formData, editorCommand: e.target.value })}
          aria-describedby="edit-app-editor-command-hint"
          placeholder="code"
          className="w-full px-3 py-2 bg-port-bg border border-port-border rounded-lg text-port-text focus:border-port-accent focus:outline-hidden font-mono text-sm"
        />
        <p id="edit-app-editor-command-hint" className="text-xs text-port-text-muted mt-1">
          Allowlisted editor name only (e.g. <code>code</code>, <code>cursor</code>, <code>zed</code>, <code>subl</code>, <code>vim</code>, <code>nvim</code>, <code>idea</code>, <code>xed</code>), optionally followed by <code>.</code>. Extra flags or arguments aren’t allowed—remove any old flags when saving. Leave blank to default to <code>code</code>.
        </p>
      </div>
    </div>
  );
}
