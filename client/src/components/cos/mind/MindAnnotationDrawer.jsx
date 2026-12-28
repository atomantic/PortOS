import { useEffect, useRef, useState } from 'react';
import useMounted from '../../../hooks/useMounted';
import { uuidv4 } from '../../../lib/uuid.js';
import {
  addPersistentMindAnnotation,
  acknowledgePersistentMindEvent,
  promotePersistentMindEvent,
} from '../../../services/apiAgents.js';
import { overMindLimit } from '../MindInputCount.jsx';
import LimitedTextarea from '../../ui/LimitedTextarea.jsx';
import FormAlert from '../../ui/FormAlert.jsx';
import { Check, StickyNote, Upload } from '../../icons';
import Drawer from '../../Drawer';
import MindOutputRating from '../../review/MindOutputRating.jsx';
import { formatDateTime } from '../../../lib/formatters';
import { ActionButton, eventLabel, eventText, MessageImages, safeMessageImages } from '../tabs/MindPanelParts.jsx';

export default function MindAnnotationDrawer({
  selectedEventId, closeSelectedEvent, events, mind, appendLocalInput, loadHistory, setLifecycleError,
}) {
  const selectedEvent = events?.find((event) => event.eventId === selectedEventId) || null;
  const [annotationText, setAnnotationText] = useState('');
  const [annotationSubmitting, setAnnotationSubmitting] = useState(false);
  const [annotationError, setAnnotationError] = useState(null);
  const [eventActionPending, setEventActionPending] = useState(null);
  const annotationSubmittingRef = useRef(false);
  const annotationDraftIdRef = useRef(null);
  const mountedRef = useMounted();
  // A resolution that outlives its event must not touch the newly selected
  // event's draft, error or action state.
  const selectedEventIdRef = useRef(selectedEventId);
  selectedEventIdRef.current = selectedEventId;

  useEffect(() => {
    annotationDraftIdRef.current = null;
    setAnnotationText('');
    setAnnotationError(null);
  }, [selectedEventId]);

  const submitAnnotation = async (event) => {
    event.preventDefault();
    const trimmed = annotationText.trim();
    if (annotationSubmittingRef.current || annotationSubmitting) return;
    if (!selectedEventId || !trimmed || !Number.isInteger(mind?.limits?.annotation) || annotationText.length > mind.limits.annotation) return;
    const id = annotationDraftIdRef.current || `annotation-${uuidv4()}`;
    annotationDraftIdRef.current = id;
    annotationSubmittingRef.current = true;
    setAnnotationSubmitting(true);
    setAnnotationError(null);
    try {
      await addPersistentMindAnnotation({ id, text: trimmed, targetEventId: selectedEventId }, { silent: true });
      appendLocalInput({ id, content: trimmed, inputKind: 'annotation', targetEventId: selectedEventId });
      if (mountedRef.current && selectedEventIdRef.current === selectedEventId) {
        setAnnotationText('');
        annotationDraftIdRef.current = null;
      }
      await loadHistory();
    } catch (error) {
      if (mountedRef.current && selectedEventIdRef.current === selectedEventId) {
        setAnnotationError(error?.message || 'The annotation was not accepted');
      }
    } finally {
      annotationSubmittingRef.current = false;
      if (mountedRef.current) setAnnotationSubmitting(false);
    }
  };

  const changeAnnotationText = (next) => {
    if (annotationError) {
      annotationDraftIdRef.current = null;
      setAnnotationError(null);
    }
    setAnnotationText(next);
  };

  const acknowledge = async (event) => {
    if (eventActionPending) return;
    setEventActionPending(event.eventId);
    setLifecycleError(null);
    try {
      await acknowledgePersistentMindEvent(event.eventId, `ack-${event.eventId}`, { silent: true });
      await loadHistory();
    } catch (error) {
      if (mountedRef.current && selectedEventIdRef.current === event.eventId) setLifecycleError(error?.message || 'Could not acknowledge the action');
    } finally {
      if (mountedRef.current) setEventActionPending(null);
    }
  };

  const promote = async (event) => {
    const content = eventText(event);
    if (!content || eventActionPending) return;
    setEventActionPending(event.eventId);
    setLifecycleError(null);
    try {
      await promotePersistentMindEvent(event.eventId, {
        id: `promotion-${event.eventId}`, approved: true, content, summary: content.slice(0, 500), type: 'learning', category: 'other',
      }, { silent: true });
      await loadHistory();
    } catch (error) {
      if (mountedRef.current && selectedEventIdRef.current === event.eventId) setLifecycleError(error?.message || 'Could not promote the action');
    } finally {
      if (mountedRef.current) setEventActionPending(null);
    }
  };

  return (
    <Drawer
      open={Boolean(selectedEventId)}
      onClose={closeSelectedEvent}
      title={selectedEvent ? eventLabel(selectedEvent.kind) : 'Event details'}
      subtitle={selectedEvent?.at ? formatDateTime(selectedEvent.at) : undefined}
      size="sm"
      closeLabel="Close event details"
    >
      {selectedEvent ? (
        <div className="space-y-5">
          <section aria-labelledby="mind-event-content-heading">
            <h3 id="mind-event-content-heading" className="text-xs font-semibold uppercase tracking-wide text-port-accent">Message</h3>
            {eventText(selectedEvent) && <p className="mt-2 whitespace-pre-wrap break-words text-sm text-port-text">{eventText(selectedEvent)}</p>}
            <MessageImages images={safeMessageImages(selectedEvent)} />
            {!eventText(selectedEvent) && safeMessageImages(selectedEvent).length === 0 && <p className="mt-2 text-sm text-port-text">{selectedEvent.kind}</p>}
          </section>

          <section aria-labelledby="mind-event-metadata-heading" className="space-y-2 border-t border-port-border pt-4">
            <h3 id="mind-event-metadata-heading" className="text-xs font-semibold uppercase tracking-wide text-port-accent">Event metadata</h3>
            <p className="break-all font-mono text-xs text-port-text-muted">{selectedEvent.eventId}</p>
            <p className="text-xs text-port-text-muted">Sequence {selectedEvent.sequence}{selectedEvent.turnId ? ` · turn ${selectedEvent.turnId}` : ''}</p>
            <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-words rounded-xl border border-port-border bg-port-bg p-3 text-[11px] text-port-text-muted">{JSON.stringify(selectedEvent.data || {}, null, 2)}</pre>
          </section>

          <div className="flex flex-wrap gap-2 border-t border-port-border pt-4">
            {selectedEvent.kind === 'mind.capability.request' && <ActionButton label="Acknowledge" icon={Check} pending={eventActionPending === selectedEvent.eventId} onClick={() => acknowledge(selectedEvent)} />}
            {['mind.summary', 'mind.reply', 'mind.thought', 'mind.memory.candidate'].includes(selectedEvent.kind) && (
              <ActionButton label="Promote to memory" icon={Upload} pending={eventActionPending === selectedEvent.eventId} disabled={!eventText(selectedEvent)} onClick={() => promote(selectedEvent)} />
            )}
          </div>

          {['mind.reply', 'mind.turn.completed'].includes(selectedEvent.kind) && (
            <MindOutputRating key={selectedEvent.eventId} onRate={async (rating, comment) => {
              await addPersistentMindAnnotation({
                id: `rating-${uuidv4()}`, targetEventId: selectedEvent.eventId, rating,
                text: comment || 'No written feedback.',
              }, { silent: true });
              await loadHistory();
            }} />
          )}
          <form onSubmit={submitAnnotation} className="space-y-3 border-t border-port-border pt-4">
            <div>
              <label htmlFor="mind-annotation-text" className="flex items-center gap-2 text-sm font-medium text-port-text"><StickyNote size={15} aria-hidden="true" /> Add a note</label>
              <p className="mt-1 text-xs text-port-text-muted">Attach context to this event without starting a new turn.</p>
            </div>
            <LimitedTextarea requireLimit limit={mind?.limits?.annotation} id="mind-annotation-text" aria-invalid={Boolean(annotationError) || undefined} aria-describedby={annotationError ? 'mind-annotation-error' : undefined} value={annotationText} onChange={(event) => changeAnnotationText(event.target.value)} rows={4} className="w-full resize-y rounded-xl border border-port-border bg-port-bg px-3 py-2 text-sm text-port-text focus:border-port-accent focus:outline-hidden" placeholder="Add context or an idea…" />
            <FormAlert id="mind-annotation-error" as="p" className="text-sm text-port-error">{annotationError ? `${annotationError} — Retry uses the same id.` : ''}</FormAlert>
            <button type="submit" disabled={!annotationText.trim() || annotationSubmitting || overMindLimit(annotationText, mind?.limits?.annotation)} title={overMindLimit(annotationText, mind?.limits?.annotation) ? 'Note exceeds the limit or limits are unavailable' : undefined} className="port-btn port-btn-primary rounded-full">{annotationSubmitting ? 'Adding note…' : annotationError ? 'Retry note' : 'Add note'}</button>
          </form>
        </div>
      ) : (
        <p className="text-sm text-port-text-muted">This event is no longer available in the retained conversation history.</p>
      )}
    </Drawer>
  );
}
