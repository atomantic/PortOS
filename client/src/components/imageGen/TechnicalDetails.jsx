/** The raw cause of a failed readiness check, collapsed next to its plain-language reason. Nothing without a cause. */
export default function TechnicalDetails({ text, className = '' }) {
  if (!text) return null;
  return (
    <details className={`w-full text-left ${className}`}>
      <summary className="cursor-pointer pointer-coarse:py-3.5 text-[11px] underline decoration-dotted opacity-85 hover:opacity-100">Technical details</summary>
      <code className="mt-1 block break-all rounded bg-port-bg/80 px-2 py-1 font-mono text-[11px] text-port-text-muted">{text}</code>
    </details>
  );
}
