import { useState } from 'react';
import { useNavigate } from '../../lib/router/index.js';
import { Terminal, Loader2 } from '../icons';
import toast from '../ui/Toast';
import { NON_PM2_TYPES } from './constants';
import { slashdoLabel, slashdoWorkflowsForApp } from '../../lib/slashdoCatalog';
import ProviderModelSelector from '../ProviderModelSelector';
import useRunWithPicker from '../../hooks/useRunWithPicker.js';
import SlashDoRunDrawer from './SlashDoRunDrawer';
import { createSlashdoTask } from '../../services/apiAgents.js';
import { queuedTaskPath } from '../cos/crossLinks.js';

// The launchable set comes from `client/src/lib/slashdoCatalog.js` — the mirror of
// the server catalog that also backs the CoS quick templates and the
// `POST /api/cos/tasks/slashdo` allowlist (#3114). Adding a workflow there lights
// it up in every surface at once.

export default function SlashDoPanel({ appId, appName, appType }) {
  const [loading, setLoading] = useState(null);
  const picker = useRunWithPicker({ preselectDefaults: false });
  // A `configurable` command opens a pre-flight drawer instead of firing
  // immediately: the run's provider / model / effort / reviewer / simplify
  // settings, plus (for `/do:next`) which work item to claim. Holds the whole
  // command entry so the drawer is titled and queued for the one that was
  // clicked. Every other command still queues on one click.
  const [drawerCommand, setDrawerCommand] = useState(null);
  const navigate = useNavigate();
  const isSwiftApp = NON_PM2_TYPES.has(appType);

  const commands = slashdoWorkflowsForApp(isSwiftApp);

  const goToQueue = (label, taskId) => {
    toast.success(`Queued ${label} agent task`);
    navigate(queuedTaskPath(taskId));
  };

  const handleRun = async (command) => {
    if (command.configurable) {
      setDrawerCommand(command);
      return;
    }
    const label = slashdoLabel(command.command);
    setLoading(command.command);
    const result = await createSlashdoTask(command.command, appId, picker.pin, { silent: true }).catch(err => {
      toast.error(err.message || `Failed to queue ${label}`);
      return null;
    });
    setLoading(null);
    if (result) goToQueue(label, result.id);
  };

  return (
    <div>
      <h2 className="text-xs text-gray-500 uppercase tracking-wide mb-2">Agent Operations</h2>
      <div className="mb-3 max-w-3xl">
        <ProviderModelSelector
          {...picker.selectorProps}
          disabled={!!loading}
        />
        <p className="mt-1 text-xs text-gray-500">Overrides apply to all actions below for this session.</p>
      </div>
      <div className="flex flex-wrap gap-2">
        {commands.map(cmd => (
          <button
            key={cmd.command}
            onClick={() => handleRun(cmd)}
            disabled={!!loading}
            title={cmd.configurable ? `${cmd.description} — opens run settings` : cmd.description}
            className={`px-3 py-1.5 ${cmd.classes} rounded-lg text-xs flex items-center gap-1.5 disabled:opacity-50 transition-colors border`}
          >
            {loading === cmd.command ? <Loader2 size={14} className="animate-spin" /> : <Terminal size={14} />}
            {slashdoLabel(cmd.command)}
          </button>
        ))}
      </div>
      {/* Task settings reset between runs; agent overrides stay in the panel. */}
      {drawerCommand && (
        <SlashDoRunDrawer
          open
          command={drawerCommand.command}
          label={slashdoLabel(drawerCommand.command)}
          appId={appId}
          appName={appName}
          agentPicker={picker}
          onClose={() => setDrawerCommand(null)}
          onQueued={(task) => {
            const label = slashdoLabel(drawerCommand.command);
            setDrawerCommand(null);
            goToQueue(label, task?.id);
          }}
        />
      )}
    </div>
  );
}
