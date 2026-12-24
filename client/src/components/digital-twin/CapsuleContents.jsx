import { BookOpen, Download, FileText, Target } from '../icons';
import MarkdownOutput from '../cos/MarkdownOutput';
import CollapsibleSection from '../ui/CollapsibleSection';
import { downloadBlob } from '../../lib/downloadBlob';

const listOf = (value) => (Array.isArray(value) ? value : null);

function Entry({ icon, label, children }) {
  return (
    <CollapsibleSection
      icon={icon}
      label={label}
      size="bar"
      className="bg-port-card border border-port-border rounded-lg"
      buttonClassName="px-3 wrap-anywhere"
      bodyClassName="px-3 pb-3 min-w-0 wrap-anywhere"
    >
      {children}
    </CollapsibleSection>
  );
}

/** What one opened Time Capsule holds: readable documents, goals and stories, and the names of the other files. */
export default function CapsuleContents({ snapshot }) {
  const { documents, ...files } = snapshot.data;
  const goals = listOf(files['goals.json']?.goals);
  // An older capsule holds the stories as a bare list.
  const stories = listOf(files['autobiography/stories.json']?.stories) ?? listOf(files['autobiography/stories.json']);
  const otherFiles = Object.keys(files)
    .filter(name => !(name === 'goals.json' && goals) && !(name === 'autobiography/stories.json' && stories));

  const download = () => downloadBlob(
    JSON.stringify(snapshot, null, 2),
    `time-capsule-${snapshot.createdAt.slice(0, 10)}-${snapshot.id.slice(0, 8)}.json`,
    'application/json',
  );

  return (
    <div>
      <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
        <h4 className="text-xs text-port-text-muted uppercase tracking-wider">Archived Files</h4>
        <button type="button" onClick={download} className="port-btn port-btn-secondary flex gap-2 min-h-[40px] pointer-coarse:min-h-11">
          <Download size={14} aria-hidden="true" />
          Download capsule
        </button>
      </div>
      <div className="space-y-2">
        {Object.entries(documents ?? {}).map(([name, content]) => (
          <Entry key={name} icon={FileText} label={name}>
            <MarkdownOutput content={content} baseLevel={5} />
          </Entry>
        ))}
        {goals?.length > 0 && (
          <Entry icon={Target} label={`Goals (${goals.length})`}>
            <ul className="space-y-3 text-sm">
              {goals.map((goal, index) => (
                <li key={goal.id ?? index}>
                  <span className="font-medium text-port-text">{goal.title}</span>
                  {goal.status && <span className="text-port-text-muted"> · {goal.status}</span>}
                  {goal.description && <p className="text-port-text-muted whitespace-pre-wrap">{goal.description}</p>}
                </li>
              ))}
            </ul>
          </Entry>
        )}
        {stories?.length > 0 && (
          <Entry icon={BookOpen} label={`Life stories (${stories.length})`}>
            <ul className="space-y-4 text-sm">
              {stories.map((story, index) => (
                <li key={story.id ?? index}>
                  {story.promptText && <p className="font-medium text-port-text">{story.promptText}</p>}
                  <p className="text-port-text-muted whitespace-pre-wrap">{story.content}</p>
                </li>
              ))}
            </ul>
          </Entry>
        )}
      </div>
      {otherFiles.length > 0 && (
        <div className="flex flex-wrap gap-1.5 mt-2">
          {otherFiles.map(name => (
            <span key={name} className="px-2 py-1 text-xs bg-port-card border border-port-border rounded text-port-text-muted">
              {name}
            </span>
          ))}
        </div>
      )}
    </div>
  );
}
