import { overMindLimit } from '../MindInputCount.jsx';
import { Link } from '../../../lib/router/index.js';
import { PROVIDERS_PAGE_PATH } from '../../../../../server/lib/navManifest.js';
import { ArrowUp, ImagePlus, RefreshCw, X } from '../../icons';
import LimitedTextarea from '../../ui/LimitedTextarea';
import FormAlert from '../../ui/FormAlert';
import FilePickerButton from '../../ui/FilePickerButton';
import PersistentMindTemporaryRoute from '../PersistentMindTemporaryRoute';
import { UPLOAD_IMAGE_ACCEPT } from '../../../lib/fileUpload';
import { MAX_MESSAGE_IMAGES, MindImage } from '../tabs/MindPanelParts.jsx';

export default function MindComposer({
  limits,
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
  const errorIds = [submitError ? 'mind-submit-error' : null, messageImageError ? 'mind-image-error' : null].filter(Boolean).join(' ') || undefined;
  return (
    <form onSubmit={submitMessage} className="shrink-0 border-t border-port-border bg-port-card/95 px-2.5 pb-[max(0.65rem,env(safe-area-inset-bottom))] pt-2.5 sm:px-4">
      <FormAlert id="mind-submit-error" as="p" className="mt-2 text-sm text-port-error">{submitError ? `${submitError} — Retry uses the same id, so it will not duplicate the input.` : ''}</FormAlert>
      <FormAlert id="mind-image-error" as="p" className="mt-2 text-sm text-port-error">{messageImageError}</FormAlert>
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
        <div className="min-w-0 flex-1"><LimitedTextarea autoSize requireLimit limit={limits?.message} id="mind-input-text" aria-invalid={Boolean(submitError || messageImageError) || undefined} aria-describedby={errorIds} value={messageText} onChange={(event) => changeMessageText(event.target.value)} onKeyDown={handleMessageKeyDown} rows={1} className="min-h-[36px] max-h-[40vh] w-full overflow-y-auto bg-transparent py-2 text-sm leading-5 text-port-text outline-hidden placeholder:text-port-text-muted" placeholder="Message Persistent Mind" /></div>
        <button type="submit" disabled={(!messageText.trim() && messageImages.length === 0) || submitting || messageImagesUploading || overMindLimit(messageText, limits?.message)} aria-label={submitting ? 'Sending message' : submitError ? 'Retry' : selectedPreset ? `Send with ${selectedPreset.label}` : 'Send message'} title={overMindLimit(messageText, limits?.message) ? 'Message exceeds the limit or limits are unavailable' : selectedPreset ? `Send this one message with ${selectedPreset.label}` : undefined} className={`pointer-coarse:min-h-11 pointer-coarse:min-w-11 flex h-9 w-9 shrink-0 items-center justify-center rounded-full transition-colors disabled:cursor-not-allowed disabled:bg-port-border disabled:text-port-text-muted ${selectedPreset ? 'bg-port-warning text-port-on-warning hover:bg-port-warning/85' : 'bg-port-accent text-port-on-accent hover:bg-port-accent/85'}`}>
          {submitting ? <RefreshCw size={17} className="animate-spin" aria-hidden="true" /> : <ArrowUp size={19} strokeWidth={2.5} aria-hidden="true" />}
        </button>
      </div>
    </form>
  );
}
