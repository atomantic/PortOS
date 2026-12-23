import { useState, useEffect, useCallback, useRef } from 'react';
import { getMySprintTickets } from '../../../services/apiJira.js';
import { AlertTriangle, RefreshCw } from '../../icons';
import BrailleSpinner from '../../BrailleSpinner';
import KanbanBoard from '../../KanbanBoard';
import JiraConfigPanel from '../JiraConfigPanel';

/**
 * Everything JIRA for one app: the integration config and the sprint Kanban
 * board it drives. Both used to live elsewhere (the config inside the Edit App
 * drawer, the board buried in the Overview tab) — they belong together, and the
 * board needs the full page width the drawer never had.
 */
export default function JiraTab({ app, onRefresh }) {
  const [tickets, setTickets] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);
  const requestRef = useRef(0);

  const configured = !!(app?.jira?.enabled && app.jira.instanceId && app.jira.projectKey);

  // Same sentinel contract as the /apps list (#3437): a failed fetch records a
  // message instead of collapsing into `[]`, which read as "you have no sprint
  // tickets" and offered no way to retry.
  const loadSprintTickets = useCallback(() => {
    if (!configured) return;
    // Generation guard: a Retry (or a JIRA-config change) while an earlier
    // request is still open must not let the older response land last.
    const generation = requestRef.current + 1;
    requestRef.current = generation;
    const isCurrent = () => requestRef.current === generation;

    setLoading(true);
    setError(null);
    getMySprintTickets(app.jira.instanceId, app.jira.projectKey, { silent: true })
      .then(rows => { if (isCurrent()) setTickets(Array.isArray(rows) ? rows : []); })
      .catch(err => { if (isCurrent()) setError(err?.message || 'Could not load JIRA sprint tickets. Check your JIRA configuration and retry.'); })
      .finally(() => { if (isCurrent()) setLoading(false); });
  }, [configured, app?.jira?.instanceId, app?.jira?.projectKey]);

  useEffect(() => { loadSprintTickets(); }, [loadSprintTickets]);

  return (
    <div className="space-y-6">
      <div>
        <h2 className="text-xs text-gray-500 uppercase tracking-wide mb-2">JIRA Configuration</h2>
        {/* The panel seeds its form once, so a change to the stored JIRA settings
            (a peer sync, another browser tab) remounts it: saving stale values
            would undo that change. Any other change to the app keeps the edit. */}
        <JiraConfigPanel key={`${app.id}:${JSON.stringify(app.jira)}`} app={app} onSaved={onRefresh} />
      </div>

      {configured && (
        <div>
          <h2 className="text-xs text-gray-500 uppercase tracking-wide mb-2">My Sprint Tickets</h2>
          {loading ? (
            <div className="flex items-center gap-2 px-3 py-2 text-sm text-gray-400">
              <BrailleSpinner text="" />
              <span>Loading tickets...</span>
            </div>
          ) : error ? (
            <div role="alert" className="flex flex-wrap items-center gap-3 px-3 py-2 bg-port-card border border-port-error/30 rounded-lg max-w-5xl">
              <AlertTriangle size={16} className="text-port-error shrink-0" aria-hidden="true" />
              <span className="text-sm text-gray-300 min-w-0">Couldn&apos;t load sprint tickets — {error}</span>
              <button
                onClick={loadSprintTickets}
                className="px-3 py-1.5 bg-port-border hover:bg-port-border/80 text-white rounded-lg text-xs flex items-center gap-1"
                aria-label={`Retry loading sprint tickets for ${app.name}`}
              >
                <RefreshCw size={14} aria-hidden="true" /> Retry
              </button>
            </div>
          ) : tickets?.length > 0 ? (
            <KanbanBoard
              tickets={tickets}
              instanceId={app.jira.instanceId}
              onTicketsChange={setTickets}
              appId={app.id}
              projectKey={app.jira.projectKey}
              boardId={app.jira.boardId}
            />
          ) : (
            <div className="px-3 py-2 text-sm text-gray-500 bg-port-card border border-port-border rounded-lg max-w-5xl">
              No tickets assigned to you in the current sprint
            </div>
          )}
        </div>
      )}
    </div>
  );
}
