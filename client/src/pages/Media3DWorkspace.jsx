import { Outlet, useMatch, useNavigate } from '../lib/router/index.js';
import { Box, Boxes } from '../components/icons';
import PageHeader from '../components/PageHeader';
import PageLayout from '../components/PageLayout';
import TabPills from '../components/ui/TabPills';
import { buildPageNavTabs } from '../lib/pageNavTabs.js';
import { getPageNavTabs } from '../../../server/lib/navManifest.js';

const TABS = buildPageNavTabs(getPageNavTabs('3d'), {
  meshes: { icon: Boxes },
  threejs: { icon: Box },
}, '3D');

export default function Media3DWorkspace() {
  const navigate = useNavigate();
  const threejs = useMatch('/3d/threejs/*');

  return (
    <PageLayout
      header={<PageHeader icon={Boxes} title="3D" />}
      navigation={(
        <TabPills
          tabs={TABS}
          activeTab={threejs ? 'threejs' : 'meshes'}
          onChange={(id) => navigate(TABS.find((tab) => tab.id === id).to)}
          ariaLabel="3D sections"
          mobileCompact
        />
      )}
      bodyClassName={threejs ? 'overflow-auto p-4' : ''}
    >
      <Outlet />
    </PageLayout>
  );
}
