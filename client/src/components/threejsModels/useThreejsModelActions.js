import { useEffect, useRef, useState } from 'react';
import { useNavigate, useSearchParams } from '../../lib/router/index.js';
import useDefaultModel, { defaultModelSelection } from '../../hooks/useDefaultModel';
import useThreejsModelFamilies, { GENERAL_FAMILY_ID, resolveFamilyId } from '../../hooks/useThreejsModelFamilies';
import { deleteThreejsModel, generateThreejsModel, getThreejsModelSource } from '../../services/apiThreejsModels.js';
import toast from '../ui/Toast';
import { copyToClipboard } from '../../lib/clipboard';


export default function useThreejsModelActions({ id, record, setRecord, refetch }) {
  const navigate = useNavigate();
  const [feedback, setFeedback] = useState('');
  const [starting, setStarting] = useState(false);
  const { families, status: familiesStatus, retry: retryFamilies } = useThreejsModelFamilies();
  const [family, setFamily] = useState(GENERAL_FAMILY_ID);
  const [referenceImages, setReferenceImages] = useState([]);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [, setSearchParams] = useSearchParams();
  // Bumped on every "Show in preview" so the same moment can be requested again
  // after the viewer scrubbed away from it; the URL alone would not change.
  const [seekToken, setSeekToken] = useState(0);
  const previewRef = useRef(null);
  // The feedback sent with the accepted run, keyed by its operation. The box is
  // cleared only when that run completes and the box still holds this text.
  const pendingFeedbackRef = useRef(null);
  const defaultModel = useDefaultModel();
  const selection = defaultModelSelection(defaultModel);

  // Kept out of the provider-sync effect above: the family belongs to the record,
  // not to the provider, so a record whose provider is gone (or an install with
  // none configured) must still read its stored family back into the picker.
  // Re-seeds per record id only, so a user's in-form change survives the
  // model events while a generation is running.
  useEffect(() => {
    setFamily(record?.family || GENERAL_FAMILY_ID);
  }, [record?.id]);

  useEffect(() => {
    setReferenceImages(record?.referenceImages || []);
  }, [record?.id]);

  useEffect(() => {
    const pending = pendingFeedbackRef.current;
    if (!pending) return;
    const run = record?.runs?.find((entry) => entry.operationId === pending.operationId);
    if (!run || run.status === 'running') return;
    pendingFeedbackRef.current = null;
    if (run.status === 'completed') {
      setFeedback((current) => (current === pending.text ? '' : current));
    }
  }, [record]);

  const handleGenerate = async () => {
    if (record?.status === 'generating') return;
    setStarting(true);
    const next = await generateThreejsModel(id, {
      ...(selection.providerId ? { providerId: selection.providerId } : {}),
      ...(selection.model ? { model: selection.model } : {}),
      effort: selection.effort,
      // Always sent so switching back to General turns the checklist OFF for
      // this pass instead of silently re-applying the record's stored family.
      // Resolved against the served taxonomy so what is sent is what the picker
      // is showing, even for a record holding a family this install dropped.
      family: resolveFamilyId(families, family),
      // Always sent so removing every view clears them instead of keeping the stored set.
      referenceImages,
      prompt: record.prompt || '',
      feedback: feedback.trim(),
    }, { silent: true }).catch((error) => {
      toast.error(error.message || 'Failed to start generation');
      return null;
    });
    setStarting(false);
    if (next) {
      setRecord(next);
      refetch();
      pendingFeedbackRef.current = { operationId: next.generationOperationId, text: feedback };
      toast.success(record.spec ? 'Refinement started' : 'Generation started');
    }
  };

  // The clip, the moment and the two parts all go in the URL, so what the viewer
  // is looking at survives a reload and can be shared.
  const handleShowFinding = (finding) => {
    setSearchParams((previous) => {
      const next = new URLSearchParams(previous);
      next.set('clip', finding.clipId);
      next.set('time', String(finding.timeSeconds));
      next.set('highlight', finding.partIds.join(','));
      return next;
    }, { replace: true });
    setSeekToken((token) => token + 1);
    previewRef.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  };

  const handleCopySource = async () => {
    const source = await getThreejsModelSource(id, { silent: true }).catch((error) => {
      toast.error(error.message || 'Failed to load source');
      return null;
    });
    if (source) await copyToClipboard(source, 'Three.js source copied');
  };

  const handleDelete = async () => {
    const ok = await deleteThreejsModel(id, { silent: true }).then(() => true).catch((error) => {
      toast.error(error.message || 'Delete failed');
      return false;
    });
    if (ok) navigate('/3d/threejs');
  };

  return {
    families, familiesStatus, retryFamilies, family, setFamily, referenceImages, setReferenceImages,
    confirmingDelete, setConfirmingDelete, seekToken, previewRef,
    starting, feedback, setFeedback, handleGenerate, handleShowFinding,
    handleCopySource, handleDelete,
  };
}
