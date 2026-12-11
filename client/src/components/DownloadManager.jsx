// Manages application download progress, save, and sharing dialogs.

import { Suspense, useEffect, useRef, useState } from 'react';
import { installStandaloneDownloadHandler, prepareDownload } from '../lib/standaloneDownload.js';
import { lazyWithReload } from '../lib/lazyWithReload';

// Keep Modal + ProgressBar out of the cold-load bundle until a standalone download opens it.
const LazyDownloadModal = lazyWithReload(() => import('./DownloadModal.jsx'));

// One app-level surface for all same-origin download links on share-capable
// touch browsers and Home Screen apps. The file stays available after canceling
// a share sheet, so another Save tap never downloads the video again.
export default function DownloadManager() {
  const [download, setDownload] = useState(null);
  const [file, setFile] = useState(null);
  const [error, setError] = useState('');
  const [sharing, setSharing] = useState(false);
  const [progress, setProgress] = useState(null);
  const [tooLarge, setTooLarge] = useState(null);
  const pending = useRef(null);

  useEffect(() => {
    const uninstall = installStandaloneDownloadHandler((next) => {
      pending.current?.abort();
      const controller = new AbortController();
      pending.current = controller;
      setDownload(next);
      setFile(null);
      setError('');
      setSharing(false);
      setProgress(null);
      setTooLarge(null);
      const onProgress = (nextProgress) => { if (!controller.signal.aborted) setProgress(nextProgress); };
      prepareDownload(next, controller.signal, onProgress).then((ready) => {
        if (!controller.signal.aborted) setFile(ready);
      }).catch((err) => {
        if (controller.signal.aborted) return;
        if (err.code === 'DOWNLOAD_TOO_LARGE') setTooLarge({ bytes: err.bytes });
        else setError(`Download failed: ${err.message}`);
      });
    });
    return () => { uninstall(); pending.current?.abort(); };
  }, []);

  const close = () => { pending.current?.abort(); setDownload(null); setFile(null); setProgress(null); setTooLarge(null); };
  const save = () => {
    const controller = pending.current;
    setSharing(true);
    setError('');
    // Invoke synchronously inside the tap, with no fetch/await before share.
    navigator.share({ files: [file] }).then(() => {
      if (!controller.signal.aborted) close();
    }).catch((err) => {
      if (!controller.signal.aborted && err.name !== 'AbortError') setError(`Could not open the share sheet: ${err.message}`);
    }).finally(() => { if (!controller.signal.aborted) setSharing(false); });
  };

  if (!download) return null;

  return (
    <Suspense fallback={null}>
      <LazyDownloadModal
        download={download}
        file={file}
        error={error}
        sharing={sharing}
        progress={progress}
        tooLarge={tooLarge}
        onClose={close}
        onSave={save}
      />
    </Suspense>
  );
}
