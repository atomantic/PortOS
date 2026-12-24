// Renders page chrome above a scrollable body with header, navigation, children, and bodyClassName.
//
// Keep page chrome outside the content gutters and scroll region. Editors may
// replace bodyClassName when their panes own scrolling; ordinary pages retain
// one padded scroll owner. PageHeader and TabPills keep their own touch spacing.
import { useInRouterContext, useLocation } from '../lib/router/index.js';
import SectionErrorBoundary from './SectionErrorBoundary';

function RouteScopedSectionBoundary({ label, children }) {
  const { pathname } = useLocation();
  return (
    <SectionErrorBoundary variant="panel" label={label} resetKey={pathname}>
      {children}
    </SectionErrorBoundary>
  );
}

export default function PageLayout({
  header,
  navigation,
  children,
  className = '',
  bodyClassName = 'overflow-auto p-4 md:p-6',
  bodyProps,
  bodyKey,
  sectionLabel,
  isolateBody,
}) {
  const inRouter = useInRouterContext();
  const shouldIsolate = isolateBody ?? Boolean(navigation);
  let bodyContent = children;

  if (shouldIsolate) {
    bodyContent = bodyKey !== undefined || !inRouter ? (
      <SectionErrorBoundary variant="panel" label={sectionLabel} resetKey={bodyKey}>
        {children}
      </SectionErrorBoundary>
    ) : (
      <RouteScopedSectionBoundary label={sectionLabel}>
        {children}
      </RouteScopedSectionBoundary>
    );
  }

  return (
    <div className={`flex h-full min-h-0 min-w-0 flex-col ${className}`}>
      {header}
      {navigation}
      <div key={bodyKey} data-page-layout-body="" {...bodyProps} className={`flex-1 min-h-0 min-w-0 ${bodyClassName}`}>
        {bodyContent}
      </div>
    </div>
  );
}
