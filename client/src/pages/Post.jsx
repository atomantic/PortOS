import { Zap } from '../components/icons';
import { WORKSPACES } from '../../../server/lib/ui/copyGlossary.js';
import { Link, useParams } from '../lib/router/index.js';
import PageHeader from '../components/PageHeader';
import PostTab from '../components/meatspace/tabs/PostTab';
import { otherPostSections, TOPIC_SURFACE_SECTIONS } from '../components/meatspace/post/practiceCatalog';
import { postIcon } from '../components/meatspace/post/postIcons';

const sections = otherPostSections('launcher');
const launcherLinks = [
  ...sections.filter(section => section.id === 'explore'),
  ...TOPIC_SURFACE_SECTIONS,
  ...sections.filter(section => section.id !== 'explore'),
];

function PostLauncherNav() {
  return (
    <nav aria-label={WORKSPACES.brainTraining.ariaLabel} className="flex min-w-0 flex-wrap gap-1.5">
      {launcherLinks.map(({ id, to, label, icon }) => {
        const Icon = postIcon(icon);
        return (
          <Link
            key={to}
            to={to}
            className={`flex items-center gap-1.5 rounded-lg border px-2 py-1 text-sm transition-colors pointer-coarse:min-h-11 ${
              id === 'explore'
                ? 'border-port-accent/40 bg-port-accent/10 text-port-accent hover:bg-port-accent/20'
                : 'border-port-border bg-port-card text-gray-400 hover:text-white'
            }`}
          >
            <Icon size={14} aria-hidden="true" />
            {label}
          </Link>
        );
      })}
    </nav>
  );
}

export default function Post() {
  const { tab, subtab, mode } = useParams();
  const launcher = !tab || tab === 'launcher';

  return (
    <div className="flex min-w-0 flex-col h-full">
      <header className="shrink-0">
        <PageHeader
          icon={Zap}
          iconColor="text-port-warning"
          title={WORKSPACES.brainTraining.label}
          actions={launcher ? <PostLauncherNav /> : null}
        />
      </header>
      <div className="min-w-0 flex-1 overflow-auto p-3 sm:p-4">
        <PostTab tab={tab} subtab={subtab} mode={mode} />
      </div>
    </div>
  );
}
