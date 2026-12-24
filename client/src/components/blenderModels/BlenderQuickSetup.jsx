import { useEffect, useState } from 'react';
import useAsyncAction from '../../hooks/useAsyncAction';
import { findCodeAnimationBlender, getCodeAnimationExecution, probeCodeAnimationExecution, updateCodeAnimationExecutionTools } from '../../services/apiCodeAnimation';

/** One click for each Blender on this computer: save it in Trusted local mode, which models need, and check it. Shows nothing when there is none to offer. */
export default function BlenderQuickSetup({ onReady }) {
  const [setup, setSetup] = useState({ found: [] });
  const [problem, setProblem] = useState('');
  useEffect(() => {
    let active = true;
    const read = async () => {
      const { platform, tools: { blender } } = await getCodeAnimationExecution({ silent: true });
      // `executable` is absent for someone who may not change the setup. PortOS can look for Blender on macOS only.
      const found = blender.executable ? [{ executable: blender.executable }]
        : blender.executable === null && platform === 'darwin' ? (await findCodeAnimationBlender({ silent: true, hostControlOptional: true })).candidates : [];
      if (active) setSetup({ found, engine: blender.engine });
    };
    // The full setup, one link away, says what is wrong.
    read().catch(() => {});
    return () => { active = false; };
  }, []);
  const [use, checking] = useAsyncAction(async (executable) => {
    setProblem('');
    await updateCodeAnimationExecutionTools({ blender: { executable, executionMode: 'trusted-local', engine: setup.engine } }, { silent: true });
    const { lanes } = await probeCodeAnimationExecution({ silent: true });
    if (lanes.blender.ready) onReady();
    else setProblem(lanes.blender.reason);
  }, { errorMessage: 'Could not set up Blender' });
  return (
    <>
      {setup.found.map(({ executable, version }) => (
        <button key={executable} type="button" className="port-btn port-btn-primary" disabled={checking} title={executable} onClick={() => use(executable)}>
          {checking ? 'Checking Blender…' : version ? `Use Blender ${version}` : 'Set up Blender'}
        </button>
      ))}
      {problem && <span role="alert" className="min-w-0 basis-full break-words text-port-error">{problem}</span>}
    </>
  );
}
