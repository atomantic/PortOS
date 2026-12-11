// Shares sidebar state through SidebarContext and useSidebarContext.

import { createContext, useContext } from 'react';

const SidebarContext = createContext({ collapsed: false, desktop: false, setCollapsed: () => {} });

export const useSidebarContext = () => useContext(SidebarContext);

export default SidebarContext;
