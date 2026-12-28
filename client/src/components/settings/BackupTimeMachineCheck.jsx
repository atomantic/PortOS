import { useEffect, useState } from 'react';
import TimeMachineBackupWarning from '../system-resources/TimeMachineBackupWarning';
import { checkTimeMachineExclusions } from '../../services/apiSystem.js';

/** Settings → Backup relies on other backups, so it checks Time Machine once when opened. */
export default function BackupTimeMachineCheck() {
  const [result, setResult] = useState(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    checkTimeMachineExclusions({ silent: true }).then(setResult, () => setFailed(true));
  }, []);
  if (failed) return <p>Could not check what Time Machine leaves out. Check it under System Resources → Storage.</p>;
  return <TimeMachineBackupWarning result={result} onResult={setResult} />;
}
