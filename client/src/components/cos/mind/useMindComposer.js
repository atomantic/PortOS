import { useRef, useState } from 'react';
import useMounted from '../../../hooks/useMounted';
import { uuidv4 } from '../../../lib/uuid.js';
import {
  sendPersistentMindMessage,
  uploadPersistentMindAttachment,
  deletePersistentMindAttachment,
} from '../../../services/apiAgents.js';
import { readFileAsBase64, validateImageFile } from '../../../lib/fileUpload';
import { findMindThinkingPreset } from '../../../lib/mindThinkingPresets.js';
import { MAX_MESSAGE_IMAGES } from '../tabs/MindPanelParts.jsx';

const MAX_MESSAGE_IMAGE_BYTES = 10 * 1024 * 1024;

const imageCapability = (mind) => {
  const capability = mind?.imageCapability;
  const status = ['supported', 'unsupported', 'unknown'].includes(capability?.status)
    ? capability.status
    : 'unknown';
  return { status, guidance: typeof capability?.guidance === 'string' ? capability.guidance : null };
};

// The sidebar can arm the route and the workspace can fill a draft, so the
// tab owns this hook even while the composer renders inside the conversation.
export default function useMindComposer({
  mind, thinkingPresets, selectedPresetId, setMindParam, closePanel,
  stickToBottomRef, appendLocalInput, loadHistory,
}) {
  const mountedRef = useMounted();
  const [messageText, setMessageText] = useState('');
  const [messageImages, setMessageImages] = useState([]);
  const [messageImagesUploading, setMessageImagesUploading] = useState(false);
  const [messageImageError, setMessageImageError] = useState(null);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState(null);
  const submittingRef = useRef(false);
  const messageImagesUploadingRef = useRef(false);
  const removingMessageImageIdsRef = useRef(new Set());
  const messageDraftIdRef = useRef(null);
  const messageDraftImagesRef = useRef(null);
  // `undefined` = the in-flight draft has not frozen a route yet; `null` = it
  // deliberately froze "no preset". A plain null would conflate the two and let
  // a retry silently re-resolve a selection the user had since changed.
  const messageDraftPresetRef = useRef(undefined);
  const selectedPreset = findMindThinkingPreset(thinkingPresets, selectedPresetId);
  const { status: imageCapabilityStatus, guidance: imageCapabilityGuidance } = imageCapability(mind);
  const imageAttachmentsUnavailable = imageCapabilityStatus === 'unsupported';

  const submitMessage = async (event) => {
    event.preventDefault();
    const trimmed = messageText.trim();
    if (submittingRef.current || submitting || messageImagesUploadingRef.current || messageImagesUploading) return;
    if ((!trimmed && messageImages.length === 0) || !Number.isInteger(mind?.limits?.message) || messageText.length > mind.limits.message) return;
    // A selection whose preset has since disappeared is refused here rather
    // than sent without it: falling through to the home profile would answer on
    // exactly the model the user was deliberately stepping away from.
    if (selectedPresetId && !selectedPreset) {
      setSubmitError('That thinking preset is no longer saved. Choose another or return to the default profile.');
      return;
    }
    const id = messageDraftIdRef.current || `message-${uuidv4()}`;
    messageDraftIdRef.current = id;
    const images = messageDraftImagesRef.current || messageImages;
    messageDraftImagesRef.current = images;
    // The route is frozen with the draft, so a duplicate click or a transport
    // retry re-submits the id AND the route the user approved — the server's
    // fingerprint covers both, so a changed selection would otherwise read as a
    // different, separately-billable request under a reused id.
    if (messageDraftPresetRef.current === undefined) {
      messageDraftPresetRef.current = selectedPreset
        ? {
          id: selectedPreset.id,
          label: selectedPreset.label,
          providerId: selectedPreset.providerId,
          model: selectedPreset.model,
          effort: selectedPreset.effort || '',
        }
        : null;
    }
    const thinkingPreset = messageDraftPresetRef.current;
    submittingRef.current = true;
    setSubmitting(true);
    setSubmitError(null);
    try {
      await sendPersistentMindMessage({
        id,
        text: trimmed,
        ...(images.length > 0 ? { images: images.map((image) => image.attachmentId) } : {}),
        ...(thinkingPreset ? { thinkingPresetId: thinkingPreset.id, thinkingPreset } : {}),
      }, { silent: true });
      stickToBottomRef.current = true;
      appendLocalInput({ id, content: trimmed, inputKind: 'message', images });
      if (!mountedRef.current) return;
      setMessageText('');
      setMessageImages([]);
      messageDraftIdRef.current = null;
      messageDraftImagesRef.current = null;
      messageDraftPresetRef.current = undefined;
      // One message, one authorization: the composer returns to the default
      // route so the next message and every scheduled wake use the home profile.
      if (thinkingPreset) clearPresetSelection();
      await loadHistory();
      stickToBottomRef.current = true;
    } catch (error) {
      if (mountedRef.current) setSubmitError(error?.message || 'The input was not accepted');
    } finally {
      submittingRef.current = false;
      if (mountedRef.current) setSubmitting(false);
    }
  };

  const resetMessageDraft = () => {
    messageDraftIdRef.current = null;
    messageDraftImagesRef.current = null;
    messageDraftPresetRef.current = undefined;
  };

  const changeMessageText = (next) => {
    if (submitError) {
      resetMessageDraft();
      setSubmitError(null);
    }
    setMessageText(next);
  };

  const changeMessageImages = (update) => {
    if (submitError) {
      resetMessageDraft();
      setSubmitError(null);
    }
    setMessageImages(update);
  };

  const uploadMessageImages = async (files) => {
    if (!mountedRef.current || messageImagesUploadingRef.current || messageImagesUploading || submittingRef.current) return;
    const selected = Array.from(files || []);
    const room = MAX_MESSAGE_IMAGES - messageImages.length;
    if (room <= 0 || selected.length === 0) return;
    const uploads = selected.slice(0, room);
    messageImagesUploadingRef.current = true;
    setMessageImagesUploading(true);
    setMessageImageError(selected.length > room ? `Only ${room} more image${room === 1 ? '' : 's'} can be attached.` : null);
    const accepted = [];
    try {
      for (const file of uploads) {
        const validationError = validateImageFile(file, MAX_MESSAGE_IMAGE_BYTES);
        if (validationError) {
          setMessageImageError(validationError);
          continue;
        }
        try {
          const data = await readFileAsBase64(file);
          if (!mountedRef.current) return;
          const attachment = await uploadPersistentMindAttachment({ filename: file.name, data }, { silent: true });
          if (!mountedRef.current) return;
          if (attachment?.attachmentId) accepted.push(attachment);
        } catch (error) {
          if (!mountedRef.current) return;
          setMessageImageError(error?.message || `Could not upload ${file.name}`);
        }
      }
      if (accepted.length > 0) changeMessageImages((current) => [...current, ...accepted].slice(0, MAX_MESSAGE_IMAGES));
    } finally {
      messageImagesUploadingRef.current = false;
      if (mountedRef.current) setMessageImagesUploading(false);
    }
  };

  const removeMessageImage = async (image) => {
    const { attachmentId, originalName } = image;
    const removingIds = removingMessageImageIdsRef.current;
    // An in-flight submit froze this attachment id; deleting it would orphan the sent message.
    if (submittingRef.current || removingIds.has(attachmentId)) return;
    removingIds.add(attachmentId);
    try {
      await deletePersistentMindAttachment(attachmentId, { silent: true });
      if (!mountedRef.current) return;
      changeMessageImages((current) => current.filter((candidate) => candidate.attachmentId !== attachmentId));
      setMessageImageError(null);
    } catch (error) {
      if (mountedRef.current) setMessageImageError(error?.message || `Could not remove ${originalName}`);
    } finally {
      removingIds.delete(attachmentId);
    }
  };

  const handleMessageKeyDown = (event) => {
    if (event.key !== 'Enter' || event.altKey || event.shiftKey || event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.repeat) {
      event.preventDefault();
      return;
    }
    void submitMessage(event);
  };

  const clearPresetSelection = () => setMindParam('preset', null);
  // Changing the armed route retires the in-flight draft id: the server's retry
  // fingerprint covers the selection, so reusing one id across two routes is a
  // different request wearing the same idempotency key.
  const selectPreset = (presetId) => {
    if (submittingRef.current || submitting) return;
    resetMessageDraft();
    setSubmitError(null);
    setMindParam('preset', presetId || null);
  };

  const prepareRepair = (workspace) => {
    changeMessageText(`${messageText ? `${messageText}\n\n` : ''}Investigate workspace diagnostics for ${workspace.appName} (app ID: ${workspace.appId}). Use a Chief of Staff agent task to diagnose and resolve the reported setup issues: ${(workspace.preflight?.warnings || []).map((warning) => warning.message).join(' ')} Do not require the failing checks before queueing the repair itself. Preserve local changes and verify the required checks after repair.`);
    closePanel();
    document.getElementById('mind-input-text')?.focus();
  };

  const resendMessage = ({ text, images } = {}) => {
    resetMessageDraft();
    setSubmitError(null);
    // A message being written stays, above the one that comes back.
    const back = typeof text === 'string' ? text : '';
    setMessageText((draft) => (draft.includes(back) ? draft : [draft, back].filter((part) => part.trim()).join('\n\n')));
    setMessageImages((draft) => [...new Map([...draft, ...(images || [])].map((image) => [image.attachmentId, image])).values()].slice(0, MAX_MESSAGE_IMAGES));
    closePanel();
    document.getElementById('mind-input-text')?.focus();
  };

  return {
    selectPreset, prepareRepair, resendMessage,
    // Typed text or attached images that a route change would discard.
    composerDirty: messageText.trim() !== '' || messageImages.length > 0,
    composerProps: {
      submitMessage, submitError, messageImageError, imageAttachmentsUnavailable, imageCapabilityGuidance,
      messageImages, removeMessageImage, submitting, messageImagesUploading, thinkingPresets, selectedPresetId,
      selectPreset, uploadMessageImages, messageText, changeMessageText, handleMessageKeyDown, selectedPreset,
    },
  };
}
