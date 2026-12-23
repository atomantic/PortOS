import { Check } from '../../icons';
import BlenderReadiness from './BlenderReadiness.jsx';
import BlenderSyncControl from './BlenderSyncControl.jsx';
import BlenderWorkspace from './BlenderWorkspace.jsx';

/**
 * A film with no shots yet, as three numbered steps: write the scripts, set up
 * Blender, sync the shots. Each step says whether it is done; the first open
 * step shows its own controls, so the next action is always the one in view.
 */
export default function BlenderSetupSteps({ blender, toolReady }) {
  const { state } = blender;
  const hasFilm = !!state.workspace?.hasFilm;
  const synced = !!state.manifest;
  const steps = [
    {
      id: 'scripts', title: 'Write the film scripts', done: hasFilm,
      hint: 'A Blender film is Python that builds and animates every shot, starting at src/film.py.',
      body: <BlenderWorkspace blender={blender} lead={<p className="text-sm text-port-text-muted">
        Create the starter workspace and edit it, or copy the brief for a coding agent. A Blender film is Python that builds and animates every shot, starting at <code className="font-mono text-xs">src/film.py</code>.
      </p>} />,
    },
    {
      id: 'blender', title: 'Set up Blender', done: toolReady,
      hint: 'Pick the installed Blender, choose Trusted local and check it.',
      body: <BlenderReadiness blender={blender} />,
    },
    {
      id: 'sync', title: 'Sync the shots', done: false,
      hint: 'Sync runs the scripts in Blender and lists their shots here.',
      body: <div className="min-w-0 space-y-2">
        <p className="text-sm text-port-text-muted">
          {synced ? 'The last sync found no shots. Add shots to the scripts, then sync again.' : <>Sync runs the film&apos;s <code className="font-mono text-xs">describe()</code> in Blender and lists its shots here.</>}
        </p>
        <BlenderSyncControl blender={blender} />
      </div>,
    },
  ];
  const current = steps.find(step => !step.done) || steps[steps.length - 1];
  return (
    <ol aria-label="Film setup" className="min-w-0 space-y-2">
      {steps.map((step, index) => {
        const open = step.id === current.id;
        return (
          <li key={step.id} aria-current={open ? 'step' : undefined}
            className={`min-w-0 rounded-lg border p-3 ${open ? 'border-port-accent/60 bg-port-bg' : 'border-port-border'}`}>
            <div className="flex min-w-0 items-start gap-3">
              <span aria-hidden="true" className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-xs font-semibold ${
                step.done ? 'bg-port-success/20 text-port-success' : open ? 'bg-port-accent text-port-on-accent' : 'border border-port-border text-port-text-muted'}`}>
                {step.done ? <Check size={14} /> : index + 1}
              </span>
              <div className="min-w-0 flex-1 space-y-2">
                <p className={`text-sm font-medium ${step.done && !open ? 'text-port-text-muted' : ''}`}>
                  {step.title}{step.done && <span className="sr-only"> (done)</span>}
                </p>
                {open ? step.body : !step.done && <p className="text-xs text-port-text-muted">{step.hint}</p>}
              </div>
            </div>
          </li>
        );
      })}
    </ol>
  );
}
