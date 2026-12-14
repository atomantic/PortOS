import { Suspense } from 'react';
import { lazyWithReload } from '../../../lib/lazyWithReload';
import { overMindLimit } from '../MindInputCount.jsx';
import { Link } from '../../../lib/router/index.js';
import { PROVIDERS_PAGE_PATH } from '../../../../../server/lib/navManifest.js';
import { ArrowUp, ImagePlus, MessageCircle, RefreshCw, X } from '../../icons';
import BrailleSpinner from '../../BrailleSpinner';
import LimitedTextarea from '../../ui/LimitedTextarea';
import FilePickerButton from '../../ui/FilePickerButton';
import PersistentMindTemporaryRoute from '../PersistentMindTemporaryRoute';
import { UPLOAD_IMAGE_ACCEPT } from '../../../lib/fileUpload';
import { ConversationItem, MAX_MESSAGE_IMAGES, MindImage, MindTurnIndicator } from './MindPanelParts.jsx';
import MindTurnActivity from './MindTurnActivity.jsx';
import { activeMindShellSessionId } from '../../../lib/mindTurnProgress.js';

// Defers @xterm/xterm until a live TUI shell session is attached.
const MindLiveShell = lazyWithReload(() => import('./MindLiveShell.jsx'));

export default function MindConversationPanel({
  limits,
  turnProgress,
  activeTurnId,
  showActivity,
  setShowActivity,
  messageListRef,
  loading,
  events,
  conversationItems,
  loadError,
  selectedEventId,
  selectEvent,
  submitMessage,
  submitError,
  messageImageError,
  imageAttachmentsUnavailable,
  imageCapabilityGuidance,
  messageImages,
  removeMessageImage,
  submitting,
  messageImagesUploading,
  thinkingPresets,
  providers,
  selectedPresetId,
  selectPreset,
  openPanel,
  isPaused,
  uploadMessageImages,
  messageText,
  changeMessageText,
  handleMessageKeyDown,
  selectedPreset,
}) {
  const liveShellSessionId = activeMindShellSessionId(events, activeTurnId);
  return (
    <section data-testid="mind-chat" aria-label="Persistent mind chat" className="flex min-w-0 h-[68dvh] min-h-[30rem] flex-col overflow-hidden rounded-[1.5rem] border border-port-border bg-port-card shadow-lg shadow-black/10 sm:min-h-[34rem] cos-wide:h-auto cos-wide:flex-1 pointer-fine:cos-wide:min-h-0">
      <header className="flex shrink-0 items-center justify-between gap-3 border-b border-port-border bg-port-card/95 px-3 py-2.5 sm:px-4">
        <h3 className="flex min-w-0 items-center gap-2 text-sm font-medium text-port-text"><span className="shrink-0">Conversation</span> <MindTurnIndicator progress={turnProgress} /></h3>
        <label htmlFor="mind-show-activity" title="Show standalone system events and context recaps" className="flex shrink-0 items-center gap-2 rounded-full border border-port-border px-2.5 py-1.5 text-[11px] text-port-text-muted">
          <input id="mind-show-activity" type="checkbox" checked={showActivity} onChange={(event) => setShowActivity(event.target.checked)} className="accent-port-accent" /> Extra history
        </label>
      </header>

      <div ref={messageListRef} data-scroll-restore="off" className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-3 py-5 sm:px-5" role="log" aria-label="Persistent mind conversation" aria-live="polite" aria-relevant="additions">
        {loading && events === null ? (
          <div className="flex h-full items-center justify-center"><BrailleSpinner text="Loading mind history" /></div>
        ) : conversationItems.length === 0 && !loadError ? (
          <div className="flex h-full flex-col items-center justify-center px-6 text-center">
            <span className="mb-3 flex h-14 w-14 items-center justify-center rounded-full bg-port-accent/10 text-port-accent"><MessageCircle size={26} aria-hidden="true" /></span>
            <p className="text-sm font-medium text-port-text">Start the conversation</p>
            <p className="mt-1 max-w-sm text-xs text-port-text-muted">Send a message below. This thread stays on this machine and carries forward across wakes.</p>
          </div>
        ) : (
          <ol className="space-y-3">
            {conversationItems.map(({ event, activity, settledEvent }) => activity ? (
              <MindTurnActivity
                key={`activity:${event.turnId}`}
                activity={activity}
                settledEvent={settledEvent}
                progress={event.turnId === activeTurnId ? turnProgress : null}
                selectedEventId={selectedEventId}
                onSelect={selectEvent}
              />
            ) : (
              <ConversationItem key={event.eventId} event={event} selectedEventId={selectedEventId} onSelect={selectEvent} />
            ))}
          </ol>
        )}
      </div>

      {liveShellSessionId && (
        <Suspense fallback={<BrailleSpinner text="Loading shell…" />}>
          <MindLiveShell key={liveShellSessionId} sessionId={liveShellSessionId} />
        </Suspense>
      )}

      <form onSubmit={submitMessage} className="shrink-0 border-t border-port-border bg-port-card/95 px-2.5 pb-[max(0.65rem,env(safe-area-inset-bottom))] pt-2.5 sm:px-4">
        {submitError && <p role="alert" className="mt-2 text-sm text-port-error">{submitError} — Retry uses the same id, so it will not duplicate the input.</p>}
        {messageImageError && <p role="alert" className="mt-2 text-sm text-port-error">{messageImageError}</p>}
        {imageAttachmentsUnavailable && (
          <p className="mt-2 text-xs text-port-text-muted">
            Image attachments are unavailable for this Mind profile. {imageCapabilityGuidance || 'Choose a vision-capable provider or model in'}{' '}
            <Link to={PROVIDERS_PAGE_PATH} className="text-port-accent underline">Settings</Link>.
          </p>
        )}
        {messageImages.length > 0 && (
          <ul aria-label="Attached images" className="mt-2 flex flex-wrap gap-2">
            {messageImages.map((image) => (
              <li key={image.attachmentId} className="relative h-16 w-16 overflow-hidden rounded-lg border border-port-border bg-port-bg">
                <MindImage image={image} className="h-full w-full object-cover" />
                <button type="button" onClick={() => void removeMessageImage(image)} disabled={submitting || messageImagesUploading} aria-label={`Remove ${image.originalName}`} className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center absolute right-0 top-0 rounded-full disabled:opacity-50">
                  <span className="port-media-overlay-strong inline-flex h-6 w-6 items-center justify-center rounded-full shadow">
                    <X size={12} aria-hidden="true" />
                  </span>
                </button>
              </li>
            ))}
          </ul>
        )}
        <PersistentMindTemporaryRoute
          presets={thinkingPresets}
          providers={providers}
          selectedPresetId={selectedPresetId}
          onSelectPreset={selectPreset}
          onManagePresets={() => openPanel('models')}
          disabled={submitting}
          paused={isPaused}
          imageCount={messageImages.length}
        />
        <div className="flex items-end gap-2 rounded-[1.35rem] border border-port-border bg-port-bg p-1.5 pl-3 focus-within:border-port-accent/70 focus-within:ring-1 focus-within:ring-port-accent/30">
          <FilePickerButton
            accept={UPLOAD_IMAGE_ACCEPT}
            multiple
            onChange={(event) => uploadMessageImages(event.target.files)}
            disabled={submitting || messageImagesUploading || imageAttachmentsUnavailable || messageImages.length >= MAX_MESSAGE_IMAGES}
            ariaLabel="Attach images"
            title={imageAttachmentsUnavailable ? 'Image attachments are unavailable for this profile' : 'Attach images'}
            className="pointer-coarse:min-h-11 pointer-coarse:min-w-11 flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-port-text-muted hover:bg-port-border/50 hover:text-port-text"
          >
            {messageImagesUploading ? <RefreshCw size={17} className="animate-spin" aria-hidden="true" /> : <ImagePlus size={18} aria-hidden="true" />}
          </FilePickerButton>
          <label htmlFor="mind-input-text" className="sr-only">Message</label>
          <div className="min-w-0 flex-1"><LimitedTextarea autoSize requireLimit limit={limits?.message} id="mind-input-text" value={messageText} onChange={(event) => changeMessageText(event.target.value)} onKeyDown={handleMessageKeyDown} rows={1} className="min-h-[36px] max-h-[40vh] w-full overflow-y-auto bg-transparent py-2 text-sm leading-5 text-port-text outline-none placeholder:text-port-text-muted" placeholder="Message Persistent Mind" /></div>
          <button type="submit" disabled={(!messageText.trim() && messageImages.length === 0) || submitting || messageImagesUploading || overMindLimit(messageText, limits?.message)} aria-label={submitting ? 'Sending message' : submitError ? 'Retry' : selectedPreset ? `Send with ${selectedPreset.label}` : 'Send message'} title={overMindLimit(messageText, limits?.message) ? 'Message exceeds the limit or limits are unavailable' : selectedPreset ? `Send this one message with ${selectedPreset.label}` : undefined} className={`pointer-coarse:min-h-11 pointer-coarse:min-w-11 flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-white transition-colors disabled:cursor-not-allowed disabled:bg-port-border disabled:text-port-text-muted ${selectedPreset ? 'bg-port-warning hover:bg-port-warning/85' : 'bg-port-accent hover:bg-port-accent/85'}`}>
            {submitting ? <RefreshCw size={17} className="animate-spin" aria-hidden="true" /> : <ArrowUp size={19} strokeWidth={2.5} aria-hidden="true" />}
          </button>
        </div>
      </form>
    </section>
  );
}
