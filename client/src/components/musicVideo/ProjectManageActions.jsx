import { Clapperboard, Copy, Trash2 } from '../icons';
import ConfirmButtonPair from '../ui/ConfirmButtonPair';
import OverflowMenu from '../ui/OverflowMenu';
import FilmCopyAction from './FilmCopyAction.jsx';
import ProjectCuts from './ProjectCuts.jsx';

const buttonCls = 'port-btn port-btn-secondary min-h-[44px] gap-1 pointer-fine:sm:min-h-0';

/**
 * The project's cuts, copies and delete controls, in Project settings › Project
 * so the page header carries only the title, the next step and the settings
 * gear. `onRestored(project)` puts a restored cut on the page; `onFork(options)`
 * forks the open project (`{ variant: 'video-generation' }` for the footage
 * fork); delete asks for an inline confirm first.
 */
export default function ProjectManageActions({ project, onRestored, cloning, saving, onFork, confirmingDelete, onDeleteRequest, onDeleteConfirm, onDeleteCancel }) {
  return (
    <div className="min-w-0 space-y-3">
      <ProjectCuts key={project.id} project={project} onRestored={onRestored} />
      <section aria-label="Fork and delete" className="flex min-w-0 flex-wrap items-center gap-2">
        <button
          type="button"
          onClick={() => onFork()}
          disabled={cloning}
          title="Create a second, separate project with the same shots and media, without the final render"
          className={buttonCls}
        >
          <Copy size={15} aria-hidden="true" /> {cloning ? 'Forking…' : 'Fork as a new project'}
        </button>
        <OverflowMenu
          label="More ways to fork"
          items={[{
            id: 'video-generation', label: 'For video generation', icon: Clapperboard, disabled: cloning,
            title: 'Keep the song and storyboard; start fresh cast, sets and mood board with footage rendering. No generation starts.',
            onSelect: () => onFork({ variant: 'video-generation' }),
          }]}
        />
        {['concat', 'composed'].includes(project.composition?.mode ?? 'concat') &&
          <FilmCopyAction key={project.id} project={project} disabled={saving || cloning} />}
        {project.libraryArchived === true && <div className="ml-auto">
          {confirmingDelete ? (
            <ConfirmButtonPair
              prompt="Delete?"
              confirmText="Delete"
              ariaLabel={`Confirm delete project ${project.name}`}
              confirmAriaLabel={`Confirm delete project ${project.name}`}
              onConfirm={onDeleteConfirm}
              onCancel={onDeleteCancel}
            />
          ) : (
            <button
              type="button"
              onClick={onDeleteRequest}
              title="Delete project"
              aria-label="Delete project"
              className={`${buttonCls} text-port-error`}
            >
              <Trash2 size={15} aria-hidden="true" /> Delete
            </button>
          )}
        </div>}
      </section>
    </div>
  );
}
