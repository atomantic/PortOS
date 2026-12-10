import { useEffect, useId, useState } from 'react';
import { getImageUpscalePlan, queueImageUpscale } from '../../services/apiImageVideo.js';
import { Maximize2 } from '../icons';
import FooterAction from './FooterAction.jsx';
import RealesrganInstallButton from './RealesrganInstallButton.jsx';

function UpscalePlan({ filename, id }) {
  const [plan, setPlan] = useState(null);
  const [readError, setReadError] = useState(null);
  const [requestError, setRequestError] = useState(null);
  const [revision, setRevision] = useState(0);
  const [submitting, setSubmitting] = useState(false);
  const [queued, setQueued] = useState(false);
  const reload = () => {
    setPlan(null);
    setReadError(null);
    setRequestError(null);
    setRevision(value => value + 1);
  };

  useEffect(() => {
    const controller = new AbortController();
    getImageUpscalePlan(filename, { silent: true, signal: controller.signal })
      .then(({ plan }) => { if (!controller.signal.aborted) setPlan(plan); })
      .catch(err => { if (!controller.signal.aborted) setReadError(err.message); });
    return () => controller.abort();
  }, [filename, revision]);

  const submit = async () => {
    setSubmitting(true);
    setRequestError(null);
    try {
      const job = await queueImageUpscale(filename, { silent: true });
      if (job.status === 'canceled') throw new Error('The upscale was canceled before it started.');
      setQueued(true);
    } catch (err) {
      setRequestError(err.message);
    } finally {
      setSubmitting(false);
    }
  };

  const runtime = plan?.runtime;
  return (
    <section id={id} aria-label="Image upscale plan" className="w-full space-y-2 rounded border border-port-border p-2 text-xs">
      {queued ? <p role="status">Upscale queued. Track progress or cancel in Media Jobs.</p> : (
        <>
          {!plan && !readError && <p role="status">Checking image and Real-ESRGAN…</p>}
          {readError && <p role="alert" className="text-port-error">{readError}</p>}
          {plan && (
            <>
              <p>{plan.source.width} × {plan.source.height} → {plan.target.width} × {plan.target.height}</p>
              <p>{runtime.installed ? 'Real-ESRGAN ready on this machine. Saves a new gallery variant.' : runtime.reason}</p>
            </>
          )}
          {requestError && <p role="alert" className="text-port-error">{requestError}</p>}
          <div className="flex flex-wrap gap-1.5">
            {runtime?.installed && (
              <FooterAction tone="accent80Busy" disabled={submitting} onClick={submit}>
                {submitting ? 'Queuing…' : 'Queue 2× upscale'}
              </FooterAction>
            )}
            {runtime?.supported && !runtime.installed && runtime.installTarget && (
              <RealesrganInstallButton installTarget={runtime.installTarget} onInstalled={reload}
                label={runtime.binaryPresent ? 'Reinstall Real-ESRGAN' : undefined} />
            )}
            {(readError || requestError || (runtime?.supported && !runtime.installed)) && <FooterAction onClick={reload}>Check again</FooterAction>}
          </div>
        </>
      )}
    </section>
  );
}

export default function LightboxImageUpscale({ filename }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  return (
    <>
      <FooterAction aria-expanded={open} aria-controls={open ? id : undefined} onClick={() => setOpen(value => !value)}>
        <Maximize2 className="w-3.5 h-3.5" /> Upscale 2×
      </FooterAction>
      {open && <UpscalePlan filename={filename} id={id} />}
    </>
  );
}
