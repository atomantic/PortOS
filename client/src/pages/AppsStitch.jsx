import { Workflow } from '../components/icons';
import PageHeader from '../components/PageHeader';
import PageLayout from '../components/PageLayout';
import StitchAutomation from '../components/apps/StitchAutomation';
import { useSidebarAppsState } from '../hooks/useSidebarApps';

export default function AppsStitch() {
  const { apps, loaded, error, refetch } = useSidebarAppsState();
  return (
    <PageLayout header={<PageHeader icon={Workflow} title="Stitch" subtitle="Connection, managed loops and recent activity across apps." />}>
      <StitchAutomation apps={apps} appsLoaded={loaded} appsError={error} onRefreshApps={refetch} />
    </PageLayout>
  );
}
