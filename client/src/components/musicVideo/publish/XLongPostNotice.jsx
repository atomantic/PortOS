// Explain the account-dependent standard X limit without blocking a long-form draft.
import { isLongXPost } from '../../../../../server/lib/musicVideo/publishCopyLimits.js';

export default function XLongPostNotice({ text }) {
  if (!isLongXPost(text)) return null;
  return <p className="text-xs text-port-text-muted">Long post: Longer-post support may be required on the signed-in X account. Review the full text in X before posting.</p>;
}
