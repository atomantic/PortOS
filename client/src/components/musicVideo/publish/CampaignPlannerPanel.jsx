/** Plan separate, operator-reviewed X campaign drafts from a film or music-video release without posting. */
import { useRef, useState } from 'react';
import { Link } from '../../../lib/router/index.js';
import { useSocketResource } from '../../../hooks/useSocketResource.js';
import { createXDraft, getXAccounts } from '../../../services/apiX.js';
import { getVideoHistoryItem } from '../../../services/apiImageVideo.js';
import { CAMPAIGN_ROLES, campaignMaster, campaignMasterRef, campaignPayload, campaignStarters } from './campaignDrafts.js';
import CampaignDraftMedia from './CampaignDraftMedia.jsx';
import PublishCard from './PublishCard.jsx';
import ListLoadError from '../../ui/ListLoadError.jsx';
import XDraftAttachments, { hasOverLimitAltText } from '../../x/XDraftAttachments.jsx';
import LimitedTextarea from '../../ui/LimitedTextarea.jsx';

const ACCOUNT_EVENTS = ['x:changed'];
const MASTER_EVENTS = ['media:history:changed'];
const BODY_MAX = 4000;

function CampaignDraftEditor({ project }) {
  const [roleId, setRoleId] = useState('release');
  const [drafts, setDrafts] = useState(() => campaignStarters(project));
  const [accountId, setAccountId] = useState('');
  const [saving, setSaving] = useState(false);
  const writePending = useRef(false);
  const { data, loading, error, refetch } = useSocketResource(
    ({ signal }) => getXAccounts({ signal, silent: true }), { events: ACCOUNT_EVENTS, resourceKey: project.id, coalesceMs: 150 },
  );
  const accounts = (data?.accounts || []).filter(account => account.enabled);
  const account = accounts.find(row => row.id === accountId) || (!accountId && accounts.length === 1 ? accounts[0] : undefined);
  const role = CAMPAIGN_ROLES.find(item => item.id === roleId);
  const draft = drafts[roleId];
  const update = patch => setDrafts(previous => ({ ...previous, [roleId]: { ...previous[roleId], ...patch } }));
  const masterRef = roleId === 'release' && !draft.saved ? campaignMasterRef(project) : null;
  const masterRead = useSocketResource(
    ({ signal }) => getVideoHistoryItem(masterRef, { signal, silent: true }),
    { events: MASTER_EVENTS, resourceKey: masterRef, enabled: !!masterRef, coalesceMs: 150 },
  );
  const master = masterRead.error ? null : campaignMaster(project, masterRead.data);
  const savedStory = typeof project.publishKit?.copy?.x?.story === 'string' ? project.publishKit.copy.x.story : '';
  const canUseStory = roleId === 'craft' || roleId === 'receipt';
  const blocked = !account ? 'Choose an enabled X account.'
    : !draft.body.trim() ? 'Write the draft text.'
      : draft.body.length > BODY_MAX ? 'Shorten the draft text.'
        : roleId === 'release' && !masterRef ? 'Render a current final video before preparing a native release.'
          : roleId === 'release' && masterRead.loading ? 'Checking the master video…'
            : roleId === 'release' && !master ? 'The selected master video is unavailable.'
          : ['craft', 'receipt'].includes(roleId) && draft.attachments.length === 0 ? 'Choose an actual evidence image.'
            : hasOverLimitAltText(draft.attachments) ? 'Shorten the image alt text.'
              : draft.attachments.some(row => !row.altText?.trim()) ? 'Describe each selected image with alt text.' : '';

  const save = async () => {
    if (blocked || draft.saved || writePending.current) return;
    writePending.current = true;
    setSaving(true);
    update({ error: '' });
    try {
      const saved = await createXDraft(campaignPayload(roleId, draft, account.id, master), {
        silent: true, ...(project.filmVersion ? { headers: { 'x-portos-release-id': project.id, 'x-portos-release-render': project.renderHistoryId } } : {}),
      });
      update({ saved: { id: saved.id, accountId: account.id } });
    } catch (err) {
      update({ error: err?.message || 'Could not save the X draft. Check X drafts before retrying.' });
    } finally {
      writePending.current = false;
      setSaving(false);
    }
  };
  return (
    <div className="space-y-3">
      <p className="text-port-text-muted">Prepare independent posts rather than putting the film, craft, evidence and conversation in one upload. Save each as a local X draft; nothing is posted or scheduled here. Continue editing and reviewing saved drafts in X.</p>
      {project.filmVersion && <p className="text-xs text-port-text-muted">The campaign’s Release draft uses the current release anchor. For the destination-specific native format, use the X posting row instead.</p>}
      <div role="group" aria-label="Campaign draft type" className="flex flex-wrap gap-2">
        {CAMPAIGN_ROLES.map(item => (
          <button type="button" key={item.id} aria-pressed={item.id === roleId} className={`port-btn ${item.id === roleId ? 'port-btn-tint' : 'port-btn-secondary'}`}
            disabled={saving} onClick={() => setRoleId(item.id)}>{item.label}{drafts[item.id].saved ? ' · Saved' : ''}</button>
        ))}
      </div>
      {error && <ListLoadError what="X accounts" error={error} onRetry={refetch} retrying={loading} />}
      <label className="block space-y-1 text-port-text-muted">
        <span>X account for this draft</span>
        <select value={draft.saved?.accountId || account?.id || ''} onChange={event => setAccountId(event.target.value)} disabled={saving || loading || !!draft.saved}
          className="w-full rounded border border-port-border bg-port-bg p-2 text-port-text">
          <option value="">{loading ? 'Loading accounts…' : 'Choose an account…'}</option>
          {accounts.map(row => <option key={row.id} value={row.id}>{row.label} (@{row.username})</option>)}
        </select>
      </label>
      {!loading && accounts.length === 0 && <Link to="/x" className="text-port-accent underline">Set up an X account</Link>}
      <p className="text-port-text-muted">{role.guidance}</p>
      <label className="block space-y-1">
        <span className="font-medium">{role.label} draft text</span>
        <LimitedTextarea aria-label={`${role.label} draft text`} rows={4} limit={BODY_MAX} value={draft.body} disabled={saving || !!draft.saved}
          onChange={event => update({ body: event.target.value })} className="w-full rounded border border-port-border bg-port-bg p-2 text-port-text" />
      </label>
      {!draft.saved && canUseStory && savedStory?.trim() && (
        <button type="button" className="port-btn port-btn-secondary" disabled={saving || draft.body.includes(savedStory) || draft.body.length + savedStory.length + 2 > BODY_MAX}
          onClick={() => update({ body: [draft.body, savedStory].filter(Boolean).join('\n\n') })}>Use saved X story</button>
      )}
      {!draft.saved && (roleId === 'release' ? (
        <div className="space-y-1">
          <p className="text-port-text-muted">Native release: the selected master only; no images or re-encodes.</p>
          {master && <XDraftAttachments attachments={[master]} />}
          {masterRef && !master && !masterRead.loading && (
            <ListLoadError what="the selected master video" error={masterRead.error || new Error('The local video file is missing or does not match this release.')} onRetry={masterRead.refetch} retrying={masterRead.loading} />
          )}
        </div>
      ) : <CampaignDraftMedia key={roleId} project={project} draft={draft} onChange={update} disabled={saving || !!draft.saved} />)}
      {draft.error && <p role="alert" className="text-port-error">{draft.error} If the save response was lost, check X drafts before trying again.</p>}
      {draft.saved ? (
        <p role="status" className="text-port-text">Draft saved locally. <Link className="text-port-accent underline" to={`/x/${encodeURIComponent(draft.saved.accountId)}/drafts`}>Open X drafts to edit and review</Link>.</p>
      ) : (
        <div className="flex flex-wrap items-center gap-2">
          <button type="button" className="port-btn port-btn-primary" disabled={saving || !!blocked} onClick={save}>{saving ? 'Saving draft…' : 'Save to X drafts'}</button>
          {blocked && <span className="text-port-text-muted">{blocked}</span>}
        </div>
      )}
      <p className="text-port-text-muted">Draft text and media selections are scratch work here until saved. Existing saved drafts remain in <Link to="/x" className="text-port-accent underline">X</Link>.</p>
    </div>
  );
}

export default function CampaignPlannerPanel({ project }) {
  if (!project?.id) return null;
  return (
    <PublishCard projectId={project.id} cardId="x-campaign" label="X campaign planner" defaultOpen={false} lazy>
      <CampaignDraftEditor key={project.id} project={project} />
    </PublishCard>
  );
}
