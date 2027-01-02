import { hasPublishReceipt, destinationPublishTitle } from '../../../../../server/lib/musicVideo/musicVideoPublishExports.js';
import { PUBLISH_TITLE_LIMITS, PUBLISH_X_HOOK_MAX, PUBLISH_COPY_NOTES_MAX } from '../../../../../server/lib/musicVideo/publishCopyLimits.js';
import LimitedTextarea, { isTextOverLimit } from '../../ui/LimitedTextarea.jsx';
import usePendingFieldEdits from '../../../hooks/usePendingFieldEdits.js';
import { useRef, useState } from 'react';
import { Copy, Sparkles } from '../../icons';
import useDefaultModel, { defaultModelSelection } from '../../../hooks/useDefaultModel';
import { pickedSelection } from '../../../lib/providers/providerModels';
import { DefaultModelRunsOn } from '../../models/DefaultModelWidget';
import { copyToClipboard } from '../../../lib/clipboard.js';
import PublishCard from './PublishCard.jsx';
import PromptPreview from './PromptPreview.jsx';
import { previewMusicVideoPublishCopy } from '../../../services/apiMusicVideo.js';
import { formatCount, formatUsd } from '../../../lib/formatters.js';
import { commitOnEnter } from '../../../lib/a11yKeyboard.js';

const COPY_NOTE_LIMIT = PUBLISH_COPY_NOTES_MAX;

// What each platform's copy is made of; `max` shows a live count against the platform's own ceiling.
export const PUBLISH_FIELDS = [
  { platform: 'youtube', label: 'YouTube', fields: [
    { key: 'title', label: 'Title', max: PUBLISH_TITLE_LIMITS.youtube },
    { key: 'description', label: 'Description', max: 5000, multiline: true },
    { key: 'tags', label: 'Tags (comma-separated)', tags: true },
  ] },
  { platform: 'shorts', label: 'YouTube Shorts', fields: [{ key: 'title', label: 'Title', max: PUBLISH_TITLE_LIMITS.shorts }, { key: 'description', label: 'Description', max: 5000, multiline: true }] },
  { platform: 'x', label: 'X', fields: [{ key: 'hook', label: 'Hook post (no links)', max: PUBLISH_X_HOOK_MAX, multiline: true }, { key: 'story', label: 'Story reply', multiline: true }] },
  { platform: 'linkedin', label: 'LinkedIn', fields: [{ key: 'post', label: 'Post text (PortOS adds the YouTube link by default)', max: 3000, multiline: true }] },
  { platform: 'facebook', label: 'Facebook', fields: [{ key: 'post', label: 'Post text (PortOS adds the YouTube link by default)', max: 63206, multiline: true }] },
  { platform: 'sunoHook', label: 'Suno Hook', fields: [{ key: 'caption', label: 'Caption', max: 300, multiline: true }] },
  { platform: 'tiktok', label: 'TikTok', fields: [{ key: 'caption', label: 'Caption', max: 2200, multiline: true }] },
  { platform: 'instagram', label: 'Instagram Reels', fields: [{ key: 'caption', label: 'Caption', max: 2200, multiline: true }] },
  { platform: 'reddit', label: 'Reddit', fields: [{ key: 'title', label: 'Title', max: PUBLISH_TITLE_LIMITS.reddit }, { key: 'body', label: 'Body (markdown)', multiline: true }] },
  { platform: 'stackerNews', label: 'Stacker News', fields: [{ key: 'title', label: 'Title', max: PUBLISH_TITLE_LIMITS.stackerNews }, { key: 'body', label: 'Body (markdown)', multiline: true }] },
  { platform: 'substackNotes', label: 'Substack Notes', fields: [{ key: 'caption', label: 'Note', max: 10000, multiline: true }] },
  { platform: 'substack', label: 'Substack', fields: [{ key: 'title', label: 'Title', max: PUBLISH_TITLE_LIMITS.substack }, { key: 'subtitle', label: 'Subtitle', max: 250 }, { key: 'body', label: 'Body (under the video)', multiline: true }] },
];

// What the writer may use beyond the notes and links; mirrors the server's
// DEFAULT_COPY_INCLUDE (song title on, everything else off, no hashtags).
const DEFAULT_INCLUDE = { title: true, lyrics: false, spend: false, chapters: false, hashtags: false };
// Generation spend across the project's production runs, as the server totals it for the draft.
const projectSpend = (project) => (project?.productionRuns || [])
  .reduce((sum, run) => sum + (Number.isFinite(Number(run?.usage?.spentUsd)) ? Number(run.usage.spentUsd) : 0), 0);

const fieldValue = (copy, platform, field) => {
  const v = copy?.[platform]?.[field.key];
  if (field.tags) return Array.isArray(v) ? v.join(', ') : '';
  return typeof v === 'string' ? v : '';
};

function CopyField({ id, field, platformLabel, initial, onSave }) {
  const submit = text => onSave(field.tags ? text.split(',').map(tag => tag.trim()).filter(Boolean) : text);
  const draft = usePendingFieldEdits({ copy: initial }, { submitOnUnmount: (_key, text) => submit(text) });
  const value = draft.value('copy');
  const over = field.max && value.length > field.max;
  const commit = () => draft.commit('copy', submit);
  const Input = field.multiline ? 'textarea' : 'input';
  return (
    <div className="space-y-0.5">
      <div className="flex items-center justify-between gap-2">
        <label htmlFor={id} className="text-[11px] text-port-text-muted">{field.label}</label>
        <div className="flex items-center gap-2">
          {field.max && <span className={`text-[10px] font-mono ${over ? 'text-port-error' : 'text-port-text-muted'}`}>{value.length}/{field.max}</span>}
          <button type="button" onClick={() => copyToClipboard(value, `${field.label} copied`)} disabled={!value}
            aria-label={`Copy ${field.label} for ${platformLabel}`} className="port-hit-target-24 pointer-coarse:min-h-11 pointer-coarse:min-w-11 text-port-text-muted disabled:opacity-40 min-h-[44px] sm:min-h-0 px-1"><Copy size={12} /></button>
        </div>
      </div>
      <Input id={id} value={value} rows={field.multiline ? 4 : undefined}
        onChange={(e) => draft.update('copy', e.target.value)} onBlur={commit} onKeyDown={field.multiline ? undefined : commitOnEnter}
        className="w-full bg-port-bg border border-port-border rounded px-1.5 py-1 text-xs min-h-[44px] pointer-fine:sm:min-h-0" />
    </div>
  );
}

export function DestinationCopy({ project, platform, save, singlePost }) {
  const entry = PUBLISH_FIELDS.find(item => item.platform === platform);
  if (!entry) return null;
  return (
    <fieldset className="min-w-0 space-y-1.5">
      <legend className="sr-only">{entry.label}</legend>
      {entry.fields.filter(field => !singlePost || field.key !== 'story').map(field => (
        <CopyField key={field.key} id={`mv-publish-${project.id}-${platform}-${field.key}`} field={field} platformLabel={entry.label}
          initial={field.key === 'title' ? destinationPublishTitle(project, platform) : fieldValue(project.publishKit?.copy, platform, field)}
          onSave={value => save({ [platform]: { [field.key]: value } })} />
      ))}
    </fieldset>
  );
}

// A one-time fill leaves each destination independently editable.
function xNotesExcerpt(text, max) {
  // Use only the director’s own words, never an invented continuation or reply.
  let excerpt = text.trim().slice(0, max).replace(/[\uD800-\uDBFF]$/, '');
  if (excerpt.length < text.trim().length && !/\s/.test(text.trim()[excerpt.length] || '')) {
    const wordBoundary = excerpt.search(/\s+\S*$/);
    if (wordBoundary > max / 2) excerpt = excerpt.slice(0, wordBoundary);
  }
  return excerpt.trimEnd();
}

function planNotesAsPosts(notes, copy, destinations, title = '') {
  const patch = {};
  const skipped = [];
  let filled = 0;
  let kept = 0;
  for (const { platform, label, fields } of destinations) {
    for (const field of fields) {
      let text = field.key === 'title' ? title : field.multiline && field.key !== 'story' ? notes : '';
      if (!text.trim()) continue;
      if (fieldValue(copy, platform, field).trim()) { kept += 1; continue; }
      if (field.max && text.length > field.max) {
        if (platform === 'x' && field.key === 'hook') {
          text = xNotesExcerpt(text, field.max);
          skipped.push(`X main post shortened to ${text.length} characters (limit ${field.max}). Full notes kept; review the excerpt before posting.`);
        } else {
          skipped.push(`${label} skipped: ${text.length} characters, limit ${field.max}.`);
          continue;
        }
      }
      patch[platform] = { ...patch[platform], [field.key]: text };
      filled += 1;
    }
  }
  const unit = title ? 'field' : 'post';
  const parts = [`Filled ${filled} ${unit}${filled === 1 ? '' : 's'}.`];
  if (kept) parts.push(`Left ${kept} that already had text.`);
  return { patch, filled, message: [...parts, ...skipped].join(' ') };
}

function copyIncludeRows(project, kit) {
  // Same filter as the server's timedLines: only cues with text and a start time reach the writer.
  const lyricLines = (project?.lyricCues || [])
    .filter((c) => typeof c?.text === 'string' && c.text.trim() && typeof c.startSec === 'number' && Number.isFinite(c.startSec)).length;
  const spend = projectSpend(project);
  return [
    { key: 'title', label: project?.source?.timelineId ? 'Video title' : 'Song title', detail: project?.name ? `"${project.name}"` : 'no title yet', available: !!project?.name },
    { key: 'lyrics', label: 'Lyrics', detail: lyricLines ? `${formatCount(lyricLines)} timed line${lyricLines === 1 ? '' : 's'}` : 'no timed lyrics', available: lyricLines > 0 },
    { key: 'chapters', label: 'Chapters', detail: kit.chapters?.length ? `${formatCount(kit.chapters.length)} from the kit` : 'from the song sections', available: true },
    { key: 'spend', label: 'Generation spend', detail: spend > 0 ? formatUsd(spend) : 'none recorded', available: spend > 0 },
    { key: 'hashtags', label: 'Hashtags and YouTube tags', detail: 'none are added unless ticked', available: true },
  ];
}

function savedDraftFields(kit) {
  return {
    notes: kit.notes || '', youtube: kit.links?.youtube || '', song: kit.links?.song || '',
    length: kit.draftOptions?.length === 'full' ? 'full' : 'short',
    ...DEFAULT_INCLUDE, ...kit.draftOptions?.include,
  };
}

export default function PublishCopyCard({ project, publishKit, enabledTargets, children }) {
  const kit = project?.publishKit || {};
  const hasCopy = Object.values(kit.copy || {}).some((fields) => fields && Object.values(fields).some((v) => (Array.isArray(v) ? v.length : !!v)));
  // Copy only for where the director posts (#9287); Suno's caption reuses the YouTube description.
  // `null` = the saved choice is not known yet (loading, or the read failed): show no platform's
  // copy rather than every platform's or "none on". `undefined` (no publishing settings) shows all.
  const platformsUnknown = enabledTargets === null;
  const copyFields = Array.isArray(enabledTargets)
    ? PUBLISH_FIELDS.filter(({ platform }) => enabledTargets.includes(platform) || (platform === 'youtube' && enabledTargets.includes('suno')))
    : (platformsUnknown ? [] : PUBLISH_FIELDS);
  const noPlatforms = Array.isArray(enabledTargets) && copyFields.length === 0;
  const idFor = (s) => `mv-publish-${project?.id}-${s}`;
  const fields = usePendingFieldEdits(savedDraftFields(kit), {
    submitOnUnmount: (key, value) => {
      if (key === 'notes') return save({ notes: value });
      if (key === 'youtube' || key === 'song') return saveLink(key, value, true);
    },
  });
  const notes = fields.value('notes');
  const youtubeUrl = fields.value('youtube');
  const songUrl = fields.value('song');
  const length = fields.value('length');
  const [confirmReplace, setConfirmReplace] = useState(false);
  // Every field saves as it is edited (posts and notes on blur, choices on change);
  // the card says so, since there is no Save button to press.
  const [saveState, setSaveState] = useState(null);
  const saveSeq = useRef(0);
  const save = (patch) => {
    const seq = ++saveSeq.current;
    setSaveState('saving');
    // Only the newest save reports, so an earlier one landing late can't claim "saved" over it.
    return publishKit.saveCopy(patch).then(saved => {
      if (seq === saveSeq.current) setSaveState(saved ? 'saved' : 'failed');
      return saved;
    });
  };
  const badLink = (value) => !!value.trim() && !/^https?:\/\//.test(value.trim());
  const saveLinkText = (key, text) => save({ links: { [key]: text.trim() } });
  const saveLink = (key, value, direct = false) => {
    if (badLink(value)) return;
    if (direct) saveLinkText(key, value);
    else fields.commit(key, text => saveLinkText(key, text));
  };
  // Mirrors the server's copyEditedSinceDraft: a draft would replace posts written or edited by hand.
  const editedAt = Date.parse(kit.copyEditedAt || '');
  const draftedAt = Date.parse(kit.copyDraftedAt || '');
  const editedSinceDraft = Number.isFinite(editedAt) && (!Number.isFinite(draftedAt) || editedAt > draftedAt);
  const includeRows = copyIncludeRows(project, kit);
  const defaultModel = useDefaultModel();
  const selection = defaultModelSelection(defaultModel);
  const links = {
    ...(/^https?:\/\//.test(youtubeUrl.trim()) ? { youtube: youtubeUrl.trim() } : {}),
    ...(/^https?:\/\//.test(songUrl.trim()) ? { song: songUrl.trim() } : {}),
  };
  const showReplaceConfirmation = () => setConfirmReplace(true);
  // What the draft sends, minus the provider choice and the replace confirmation; the preview route takes the same body.
  const draftInput = {
    notes, links,
    include: Object.fromEntries(includeRows.map(({ key, available }) => [key, available && fields.value(key)])),
    length,
  };
  const draft = (replaceEdited = false) => publishKit.draftCopy({
    ...pickedSelection(selection),
    ...draftInput,
    ...(replaceEdited ? { replaceEdited: true } : {}),
  }, showReplaceConfirmation);
  const [notesMessage, setNotesMessage] = useState('');
  const [shared, setShared] = useState(false);
  const [editedTitle, setTitle] = useState(null);
  const title = editedTitle ?? project?.name ?? '';
  const [sharedBody, setBody] = useState(null);
  const body = sharedBody ?? notes;
  const applyText = async (text, heading) => {
    // The release's own name already supplies the live title. Do not freeze
    // that automatic default as explicit copy by filling the shared fields.
    const customHeading = project?.source?.timelineId && heading?.trim() === project.name?.trim() ? '' : heading;
    const plan = planNotesAsPosts(text, kit.copy, copyFields.filter(({ platform }) => !hasPublishReceipt(kit.posts?.[platform])), customHeading);
    setNotesMessage('');
    if (!plan.filled || await save(plan.patch)) {
      const followupNote = plan.patch.x?.hook && kit.postOptions?.x?.xFollowup
        ? ' X main post filled. Turn off Follow-up to see it; the follow-up caption is unchanged.' : '';
      setNotesMessage(plan.message + followupNote);
    }
  };
  const onDraft = () => (editedSinceDraft ? showReplaceConfirmation() : draft());

  return (
    <>
      <PublishCard projectId={project?.id} cardId="copy" label="Release copy" icon={Sparkles}
        summary={hasCopy ? 'Drafted' : 'Not drafted yet'} defaultOpen={!hasCopy}>
        <p className="text-port-text-muted">Draft from your notes and links, or write directly in each destination. The writer only runs when you press Draft.</p>
        {project?.source?.timelineId && <p className="text-xs text-port-text-muted">Blank destination titles use the Publish title until you edit them. Clearing an unfinished title restores the default.</p>}
        <div className="grid gap-3 [grid-template-columns:repeat(auto-fit,minmax(min(100%,21rem),1fr))]">
          <div className="min-w-0 space-y-2">
            <div className="space-y-0.5">
              <label htmlFor={idFor('notes')} className="text-[11px] text-port-text-muted">Making-of notes (your story, in your words)</label>
              <LimitedTextarea id={idFor('notes')} value={notes} limit={COPY_NOTE_LIMIT} rows={4} onChange={(e) => fields.update('notes', e.target.value)}
                onBlur={() => fields.commit('notes', value => save({ notes: value }))}
                className="w-full bg-port-bg border border-port-border rounded px-1.5 py-1 text-xs" />
              <p className={`text-[11px] font-mono ${isTextOverLimit(notes, COPY_NOTE_LIMIT) ? 'text-port-error' : 'text-port-text-muted'}`}>
                {formatCount(notes.length)} / {formatCount(COPY_NOTE_LIMIT)} characters, all sent to the writer
              </p>
              <div className="flex flex-wrap items-center gap-2">
                <button type="button" onClick={() => applyText(notes)} disabled={!notes.trim() || publishKit.saving || platformsUnknown || noPlatforms || isTextOverLimit(notes, COPY_NOTE_LIMIT)}
                  className="bg-port-card border border-port-border disabled:opacity-50 rounded px-2 py-1.5 text-xs min-h-[44px] pointer-fine:sm:min-h-0">Use my notes as the posts</button>
              </div>
            </div>
            <div className="grid sm:grid-cols-2 gap-2">
              <div>
                <label htmlFor={idFor('youtube-url')} className="block text-[11px] text-port-text-muted">Full video URL (optional)</label>
                <input id={idFor('youtube-url')} value={youtubeUrl} onChange={(e) => fields.update('youtube', e.target.value)} onKeyDown={commitOnEnter} onBlur={() => saveLink('youtube', youtubeUrl)} placeholder="https://…"
                  className="w-full bg-port-bg border border-port-border rounded px-1.5 py-1 text-xs min-h-[44px] pointer-fine:sm:min-h-0" />
                {badLink(youtubeUrl) && <p className="text-[11px] text-port-warning">Not saved: a link starts with https://</p>}
              </div>
              <div>
                <label htmlFor={idFor('song-url')} className="block text-[11px] text-port-text-muted">Song URL (optional)</label>
                <input id={idFor('song-url')} value={songUrl} onChange={(e) => fields.update('song', e.target.value)} onKeyDown={commitOnEnter} onBlur={() => saveLink('song', songUrl)} placeholder="https://…"
                  className="w-full bg-port-bg border border-port-border rounded px-1.5 py-1 text-xs min-h-[44px] pointer-fine:sm:min-h-0" />
                {badLink(songUrl) && <p className="text-[11px] text-port-warning">Not saved: a link starts with https://</p>}
              </div>
            </div>
          </div>
          <div className="min-w-0 space-y-2">
            <fieldset className="space-y-1 rounded border border-port-border p-2">
              <legend className="px-1 text-[11px] font-medium">Draft from (plus your notes and links)</legend>
              {includeRows.map(({ key, label, detail, available }) => (
                <label key={key} htmlFor={idFor(`include-${key}`)} className={`flex items-center gap-2 min-h-[44px] pointer-fine:sm:min-h-0 ${available ? '' : 'opacity-50'}`}>
                  <input id={idFor(`include-${key}`)} type="checkbox" checked={available && fields.value(key)} disabled={!available || publishKit.drafting}
                    onChange={(e) => {
                      const checked = e.target.checked;
                      fields.choose(key, checked, value => save({ draftOptions: { include: { [key]: value } } }));
                    }} />
                  <span>{label} <span className="text-port-text-muted">· {detail}</span></span>
                </label>
              ))}
            </fieldset>
            <fieldset className="flex flex-wrap items-center gap-x-3 gap-y-1">
              <legend className="text-[11px] text-port-text-muted mb-0.5">Length</legend>
              {[['short', 'A sentence or two'], ['full', 'Full making-of']].map(([value, label]) => (
                <label key={value} htmlFor={idFor(`length-${value}`)} className="flex items-center gap-1.5 min-h-[44px] pointer-fine:sm:min-h-0">
                  <input id={idFor(`length-${value}`)} type="radio" name={idFor('length')} value={value} checked={length === value}
                    disabled={publishKit.drafting} onChange={() => fields.choose('length', value, next => save({ draftOptions: { length: next } }))} />
                  {label}
                </label>
              ))}
            </fieldset>
            <PromptPreview summary="What Draft copy will send" inputKey={JSON.stringify({ ...draftInput, title: draftInput.include.title ? project?.name : null })}
              disabled={!project?.id || platformsUnknown || noPlatforms || isTextOverLimit(notes, COPY_NOTE_LIMIT)}
              load={(options) => previewMusicVideoPublishCopy(project.id, draftInput, { ...options, ...(project.filmVersion ? { headers: { 'x-portos-release-render': project.renderHistoryId } } : {}) })} />
            <div className="flex flex-wrap items-end gap-2">
              <DefaultModelRunsOn />
              <button type="button" onClick={onDraft} disabled={publishKit.drafting || publishKit.saving || platformsUnknown || noPlatforms || confirmReplace || isTextOverLimit(notes, COPY_NOTE_LIMIT)}
                className="port-btn port-btn-tint flex items-center gap-1 disabled:opacity-50 rounded px-2 py-1.5 text-xs min-h-[44px] pointer-fine:sm:min-h-0">
                <Sparkles size={13} /> {publishKit.drafting ? 'Drafting…' : (kit.copy ? 'Redraft copy' : 'Draft copy')}
              </button>
            </div>
          </div>
        </div>
        {confirmReplace && (
          <div role="alert" className="flex flex-wrap items-center gap-2 rounded border border-port-warning/50 bg-port-warning/10 p-2">
            <span className="flex-1 min-w-[12rem]">Drafting replaces the posts you wrote or edited below.</span>
            <button type="button" disabled={publishKit.saving || isTextOverLimit(notes, COPY_NOTE_LIMIT)} onClick={() => { setConfirmReplace(false); draft(true); }}
              className="bg-port-warning/20 text-port-warning rounded px-2 py-1.5 min-h-[44px] pointer-fine:sm:min-h-0">Replace them</button>
            <button type="button" onClick={() => setConfirmReplace(false)}
              className="text-port-text-muted px-2 py-1.5 min-h-[44px] pointer-fine:sm:min-h-0">Keep mine</button>
          </div>
        )}
        {noPlatforms && <p className="text-port-text-muted">Turn on a platform under Release destinations to draft its copy.</p>}
      </PublishCard>
      <div className="rounded-lg border border-port-border bg-port-card px-3 py-2 text-xs space-y-2">
        <label className="flex min-h-8 cursor-pointer items-center gap-2 font-medium">
          <input type="checkbox" className="accent-port-accent" checked={shared} onChange={event => setShared(event.target.checked)} />
          Use a shared title and copy
        </label>
        {shared && (
          <div className="grid gap-2 [grid-template-columns:repeat(auto-fit,minmax(min(100%,18rem),1fr))]">
            <div className="space-y-2">
              <label className="block" htmlFor={idFor('shared-title')}>Shared title</label>
              <input id={idFor('shared-title')} className="w-full rounded border border-port-border bg-port-bg p-2" value={title} onChange={e => setTitle(e.target.value)} />
              <p className="text-port-text-muted">Fill blank fields once for included, unfinished posts. Existing text stays intact. You can edit each result below.</p>
            </div>
            <div className="space-y-2">
              <label className="block" htmlFor={idFor('shared-body')}>Shared copy</label>
              <textarea id={idFor('shared-body')} rows={3} className="w-full rounded border border-port-border bg-port-bg p-2" value={body} onChange={e => setBody(e.target.value)} />
              <button type="button" className="port-btn port-btn-tint" disabled={publishKit.saving || platformsUnknown || noPlatforms || (!title.trim() && !body.trim())}
                onClick={() => applyText(body, title)}>Fill empty fields</button>
            </div>
          </div>
        )}
        {notesMessage && <p role="status">{notesMessage}</p>}
        {saveState && (
          <p role="status" className={`text-[11px] ${saveState === 'failed' ? 'text-port-error' : 'text-port-text-muted'}`}>
            {saveState === 'saving' ? 'Saving…' : saveState === 'saved' ? 'All changes saved' : 'Last change did not save. Edit the field again to retry.'}
          </p>
        )}
      </div>
      {children ? children(save) : copyFields.map(({ platform }) => (
        <DestinationCopy key={platform} project={project} platform={platform} save={save} />
      ))}
    </>
  );
}
