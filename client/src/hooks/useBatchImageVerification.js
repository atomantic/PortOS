/**
 * Sequential batch image verification: selection, progress, cancel/unmount abort, tally and one summary toast.
 *
 * Use when: a surface verifies several gallery images. Every verification is a
 * (possibly paid) vision-model call, so no further call starts once the batch is
 * canceled or the owner unmounts.
 *
 * `onSettled` fires after a finished batch, and after a cancel that already
 * saved at least one verdict; never on unmount.
 */

import { useEffect, useRef, useState } from 'react';
import toast from '../components/ui/Toast';
import { verifyImageNow } from '../services/apiImageVerifier';

export default function useBatchImageVerification({ onVerified, onSettled }) {
  const [selected, setSelected] = useState([]); // filenames
  const [verifying, setVerifying] = useState(false);
  const [progress, setProgress] = useState({ current: 0, total: 0 });
  const controllerRef = useRef(null);
  const verifiedCountRef = useRef(0);

  useEffect(() => () => {
    controllerRef.current?.abort();
    controllerRef.current = null;
  }, []);

  const toggle = (filename) => {
    setSelected((s) => s.includes(filename) ? s.filter((x) => x !== filename) : [...s, filename]);
  };

  const cancel = () => {
    const hasUnshownVerdicts = controllerRef.current !== null && verifiedCountRef.current > 0;
    controllerRef.current?.abort();
    controllerRef.current = null;
    setVerifying(false);
    setSelected([]);
    if (hasUnshownVerdicts) onSettled();
  };

  // `filenames` lets a surface with its own selection model skip this hook's.
  const run = async (profileId, reviewer, filenames = selected) => {
    if (filenames.length === 0 || controllerRef.current) return;
    const controller = new AbortController();
    const { signal } = controller;
    controllerRef.current = controller;
    verifiedCountRef.current = 0;
    setVerifying(true);

    let passCount = 0;
    let failCount = 0;
    let errorCount = 0;

    for (const [index, filename] of filenames.entries()) {
      if (signal.aborted) return;
      setProgress({ current: index + 1, total: filenames.length });
      try {
        // No `prompt`: the server reads the full one from the image's sidecar.
        const result = await verifyImageNow({ filename, profileId, reviewer }, { signal, silent: true });
        if (signal.aborted) return;
        verifiedCountRef.current++;
        if (result?.verdict === 'pass') passCount++;
        else if (result?.verdict === 'fail') failCount++;
        onVerified?.(filename, result);
      } catch (err) {
        if (signal.aborted) return;
        errorCount++;
        console.error(`Verification error on ${filename}:`, err);
      }
    }

    controllerRef.current = null;
    setVerifying(false);
    setSelected([]);
    const tally = `${passCount} passed, ${failCount} defect(s) flagged`;
    if (errorCount > 0) toast.warning(`Batch verification: ${tally}, ${errorCount} could not be verified.`);
    else toast.success(`Batch verification complete: ${tally}.`);
    onSettled();
  };

  return { selected, setSelected, toggle, verifying, progress, run, cancel };
}
