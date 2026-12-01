import CatalogShotReferenceProblems from './CatalogShotReferenceProblems.jsx';

const SUBJECT_GROUPS = [['character', 'Cast'], ['place', 'Environments'], ['object', 'Objects']];

function SubjectGroup({ heading, subjects }) {
  return (
    <div className="min-w-0">
      <h4 className="font-semibold text-port-text">{heading}</h4>
      {subjects.length === 0 ? <p className="text-port-text-muted">None identified</p> : (
        <ul className="space-y-1">
          {subjects.map(subject => (
            <li key={subject.id} className="min-w-0 break-words">
              <span className="font-medium text-port-text">{subject.name}</span>
              <p className="text-port-text-muted">{subject.source}</p>
              {!subject.omitted && <p>Frame: {subject.frame.join(', ') || 'No separate reference'} · Clip: {subject.clip.join(', ') || 'No separate reference'}</p>}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

export default function ShotReferenceReview({ catalog, sceneId, disabled }) {
  const checkin = catalog?.checkin;
  const plan = checkin?.shotReferenceSubjects?.[sceneId];
  if (!catalog) return null;
  return (
    <section aria-label="Cast and sets for this shot" className="@container min-w-0 space-y-2 rounded border border-port-border bg-port-bg p-3 text-xs">
      <h3 className="text-sm font-semibold text-port-text">Cast &amp; Sets for this shot</h3>
      {catalog.error ? (
        <p role="alert" className="text-port-error">{catalog.error}{' '}
          <button type="button" className="min-h-11 rounded border border-port-border px-2" onClick={catalog.retry}>Retry</button>
        </p>
      ) : !checkin ? <p className="text-port-text-muted">Checking shot references…</p> : !plan ? (
        <p className="text-port-text-muted">{checkin.problems?.length ? 'Resolve the catalog problems in Cast & Sets to see the shot breakdown.' : 'No catalog reference breakdown is available for this shot.'}</p>
      ) : (
        <>
          <p className="text-port-text-muted">
            Frame references: {plan.frameMode} · Clip references: {plan.clipMode}. This is the shot plan and its extra reference images, not an analysis of the selected takes. A clip’s opening image can already show a subject without an extra reference.
          </p>
          {plan.plannedLocation && <p><span className="font-medium text-port-text">Shot-sheet location:</span> {plan.plannedLocation}</p>}
          <div className="grid gap-2 @lg:grid-cols-3">
            {SUBJECT_GROUPS.map(([kind, heading]) => <SubjectGroup key={kind} heading={heading} subjects={plan.subjects.filter(subject => subject.kind === kind)} />)}
          </div>
        </>
      )}
      <CatalogShotReferenceProblems checkin={checkin} sceneId={sceneId} disabled={disabled || catalog.repairing}
        repairError={catalog.repairError} onRepair={catalog.repair} />
    </section>
  );
}
