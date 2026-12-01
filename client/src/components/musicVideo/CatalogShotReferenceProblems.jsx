import { formatCount } from '../../utils/formatters.js';

const BUTTON = 'min-h-11 rounded border border-port-border px-3 text-sm text-port-text hover:bg-port-border/40 disabled:opacity-50 pointer-fine:sm:min-h-8';

function ReferenceProblemsList({ problems, reviewing = false, disabled, onRepair, onOpenShot }) {
  return (
    <ul className="max-h-48 space-y-1 overflow-y-auto">
      {problems.map(problem => (
        <li key={problem.id || problem.sceneId} className="flex flex-wrap items-center gap-2">
          <span className={`min-w-0 flex-1 basis-48 break-words ${reviewing || problem.code === 'omitted-subject' ? 'text-port-text-muted' : ''}`}>
            <span>{problem.message}</span>
            {!reviewing && problem.detail && <span className="block text-port-text-muted">{problem.detail}</span>}
          </span>
          {!reviewing && problem.fix && onRepair && <button type="button" disabled={disabled} onClick={() => onRepair(problem.id)} className={BUTTON}>{problem.fix}</button>}
          {!reviewing && problem.omit && onRepair && <button type="button" disabled={disabled} onClick={() => onRepair(problem.omit.id)}
            title="Excludes this subject from future render inputs. This is not a dismissal." className={BUTTON}>{problem.omit.label}</button>}
          {problem.review && onRepair && <button type="button" disabled={disabled} onClick={() => onRepair(problem.review.id)}
            title={reviewing ? 'Show this advisory again without editing the shot' : 'Hide this advisory until its inputs change. No render inputs change.'}
            className={BUTTON}>{reviewing ? 'Show again' : 'Keep as is'}</button>}
          {onOpenShot && <button type="button" onClick={() => onOpenShot(problem.sceneId)} aria-label={`Open shot ${formatCount(problem.shot)}`} className={BUTTON}>Open shot</button>}
        </li>
      ))}
    </ul>
  );
}

/** Advisory shot reference checks, including saved picks that need catalog replacements. */
export default function CatalogShotReferenceProblems({ checkin, sceneId, disabled = false, repairError, onRepair, onRemap, onOpenShot }) {
  const movable = sceneId ? 0 : checkin?.movableShotReferences || 0;
  const inScope = row => !sceneId || row.sceneId === sceneId;
  const problems = (checkin?.shotReferenceProblems || []).filter(inScope);
  const dismissed = (checkin?.dismissedShotReferenceProblems || []).filter(inScope);
  if (!movable && !problems.length && !dismissed.length && !repairError) return null;
  const listProps = { disabled, onRepair, onOpenShot };
  return (
    <div role="group" className="space-y-2 text-xs text-port-warning" aria-label="Shot references">
      {repairError && <p role="alert" className="text-xs text-port-error">{repairError}</p>}
      {movable > 0 && (
        <div className="flex flex-wrap items-center gap-2">
          <p className="min-w-0">{formatCount(movable)} saved shot {movable === 1 ? 'reference' : 'references'} cannot reach new renders, but the catalog offers the same {movable === 1 ? 'image' : 'images'}.</p>
          <button type="button" disabled={disabled} onClick={onRemap} className={BUTTON}>Move to catalog images</button>
        </div>
      )}
      {problems.length > 0 && <ReferenceProblemsList problems={problems} {...listProps} />}
      {dismissed.length > 0 && (
        <details className="text-port-text-muted">
          <summary className="cursor-pointer py-1">Dismissed advisories ({formatCount(dismissed.length)})</summary>
          <ReferenceProblemsList problems={dismissed} reviewing {...listProps} />
        </details>
      )}
    </div>
  );
}
