import toast from '../ui/Toast';

/** A refused media delete that lists no usage: its message, with Delete anyway and Keep. */
export function toastDeleteRefused({ id, message, onForce }) {
  toast.warning((t) => (
    <div className="space-y-2">
      <p>{message}</p>
      <div className="flex gap-2">
        <button type="button" className="port-btn port-btn-danger min-h-[44px]" onClick={() => { toast.dismiss(t.id); onForce(); }}>Delete anyway</button>
        <button type="button" className="port-btn port-btn-secondary min-h-[44px]" onClick={() => toast.dismiss(t.id)}>Keep</button>
      </div>
    </div>
  ), { id, duration: Infinity, label: 'Delete refused' });
}
