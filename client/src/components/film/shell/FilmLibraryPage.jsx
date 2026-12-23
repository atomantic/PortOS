// The Film library: starts a screenplay (blank or from an idea) in Writers Room or imports a Film bundle, then lists the films.
import { useState } from 'react';
import { useNavigate, Link } from '../../../lib/router/index.js';
import { Clapperboard } from '../../icons';
import PageHeader from '../../PageHeader';
import PageLayout from '../../PageLayout';
import FilePickerButton from '../../ui/FilePickerButton';
import FilmProjectLibrary from '../FilmLibrary.jsx';
import useMounted from '../../../hooks/useMounted';
import useAsyncAction from '../../../hooks/useAsyncAction';
import StartFromIdea from '../../threads/StartFromIdea';
import { showBoardUndoToast } from '../../ui/BoardUndoToast';
import { developIdea, undevelopIdea } from '../../../services/apiBrainThreads.js';
import { createWritersRoomWork, deleteWritersRoomWork, importFilmBundle } from '../../../services/apiWritersRoom';

export default function FilmLibraryPage() {
  const navigate = useNavigate();
  const mounted = useMounted();
  const [title, setTitle] = useState('');
  const [importing, setImporting] = useState(false);
  const [importError, setImportError] = useState('');
  const importBundle = async (event) => {
    const file = event.target.files?.[0];
    if (!file || importing) return;
    setImporting(true);
    setImportError('');
    try {
      const result = await importFilmBundle(file, { silent: true });
      if (mounted.current) navigate(`/film/${encodeURIComponent(result.work.id)}`);
    } catch (error) {
      if (mounted.current) setImportError(error.message || 'Could not import Film bundle');
    } finally { if (mounted.current) setImporting(false); }
  };
  const [create, creating] = useAsyncAction(async () => {
    const work = await createWritersRoomWork({ title: title.trim(), kind: 'screenplay' }, { silent: true });
    if (mounted.current) navigate(`/film/${encodeURIComponent(work.id)}/script`);
  });
  const [startFrom, starting] = useAsyncAction(async (idea) => {
    const { target } = await developIdea(idea.source, 'screenplay', { silent: true });
    if (mounted.current) navigate(target.openPath);
    // One click made a screenplay; one click takes it back and leaves the idea open.
    showBoardUndoToast(`Screenplay started from “${idea.title}”`, () => undevelopIdea(idea.source, { kind: target.kind, id: target.id })
      .then(() => {
        // Leave the screenplay's page before it is gone.
        navigate('/film');
        return deleteWritersRoomWork(target.id);
      }).then(() => true, () => false));
  });
  return (
    <PageLayout
      className="film"
      header={
        <PageHeader
          compact
          icon={Clapperboard}
          title="Film"
          subtitle="Screenplay & shot studio"
          actions={<Link to="/writers-room" className="port-studio-btn">Writers Room</Link>}
        />
      }
      bodyClassName="overflow-auto p-3 sm:p-4"
    >
      <div className="mx-auto max-w-7xl space-y-3">
        <form
          className="flex flex-wrap items-end gap-2 rounded-lg border border-port-border bg-port-card p-3"
          onSubmit={(event) => {
            event.preventDefault();
            if (!creating && title.trim()) create();
          }}
        >
          <div className="min-w-0 flex-1 basis-56">
            <label className="text-xs font-medium text-port-text-muted" htmlFor="film-title">
              New screenplay in Writers Room
            </label>
            <input
              id="film-title"
              className="mt-1 block min-h-9 w-full rounded border border-port-border bg-port-bg px-2.5 text-sm pointer-coarse:min-h-11"
              placeholder="Working title"
              maxLength={300}
              value={title}
              onChange={(event) => setTitle(event.target.value)}
            />
          </div>
          <button
            type="submit"
            className="port-studio-btn port-studio-btn-primary min-h-9 px-3 text-xs pointer-coarse:min-h-11"
            disabled={creating || !title.trim()}
          >
            Write screenplay
          </button>
        </form>
        <StartFromIdea onPick={startFrom} busy={starting} />
        <div className="flex flex-wrap items-center gap-2">
          <FilePickerButton className="port-studio-btn" accept=".zip,application/zip" disabled={importing} onChange={importBundle}>
            {importing ? 'Importing…' : 'Import Film bundle'}
          </FilePickerButton>
          <span className="text-xs text-port-text-muted">These bundles cover Writers Room Film drafts. Production Films have their own bundle controls in Production; Footage and code-rendered Music Video projects have separate bundle controls in Music Video; other Music Video modes are not yet supported. ZIP64 imports require PostgreSQL and available disk space.</span>
          {importError && <p role="alert" className="basis-full text-xs text-port-error">{importError}</p>}
        </div>

        <FilmProjectLibrary />
      </div>
    </PageLayout>
  );
}
