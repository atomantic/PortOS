import { useId } from 'react';
import { Outlet, useMatch, useNavigate } from '../lib/router/index.js';
import { Box, Boxes, User } from '../components/icons';
import PageHeader from '../components/PageHeader';
import PageLayout from '../components/PageLayout';
import TabPills, { tabButtonId, tabPanelId } from '../components/ui/TabPills';
import { buildPageNavTabs } from '../lib/pageNavTabs.js';
import { getPageNavTabs } from '../../../server/lib/navManifest.js';

const TABS = buildPageNavTabs(getPageNavTabs('3d'), {
  meshes: { icon: Boxes },
  threejs: { icon: Box },
  avatars: { icon: User },
}, '3D');

export default function Media3DWorkspace() {
  const navigate = useNavigate();
  const tabPrefix = useId();
  const threejs = useMatch('/3d/threejs/*');
  const avatars = useMatch('/3d/avatars/*');
  const activeTab = avatars ? 'avatars' : (threejs ? 'threejs' : 'meshes');

  return (
    <PageLayout
      header={<PageHeader icon={Boxes} title="3D" />}
      navigation={(
        <TabPills
          tabs={TABS}
          activeTab={activeTab}
          onChange={(id) => navigate(TABS.find((tab) => tab.id === id).to)}
          ariaLabel="3D sections"
          controlsIdPrefix={tabPrefix}
          mobileCompact
        />
      )}
      bodyClassName={threejs ? 'overflow-auto p-4' : ''}
      bodyProps={{
        role: 'tabpanel',
        id: tabPanelId(tabPrefix, activeTab),
        'aria-labelledby': tabButtonId(tabPrefix, activeTab),
      }}
    >
      <Outlet />
    </PageLayout>
  );
}
