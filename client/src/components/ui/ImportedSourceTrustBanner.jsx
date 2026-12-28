// Review-then-trust prompt for imported source, shared by the DAW and Music Video.

import { useState } from 'react';
import Banner from './Banner.jsx';
import toast from './Toast';

/**
 * `onTrust` calls the server's trust route and adopts the result; the review box is remembered per `recordId` only.
 */
export default function ImportedSourceTrustBanner({ recordId, description, onTrust, className }) {
  const [reviewedId, setReviewedId] = useState(null);
  const [trusting, setTrusting] = useState(false);
  return <Banner tone="warning" size="md" title="Imported source is inert" className={className}>
    <p>{description}</p>
    <label><input type="checkbox" checked={reviewedId === recordId} onChange={event => setReviewedId(event.target.checked ? recordId : null)} /> I reviewed this source and trust it to run locally.</label>{' '}
    <button type="button" className="port-studio-btn" disabled={trusting || reviewedId !== recordId} onClick={async () => {
      setTrusting(true);
      try { await onTrust(); setReviewedId(null); }
      catch (error) { toast.error(error?.message || 'Could not trust imported source'); }
      finally { setTrusting(false); }
    }}>Trust imported source</button>
  </Banner>;
}
