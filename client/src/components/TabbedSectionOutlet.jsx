// Wraps a tabbed section outlet in localized error isolation and an optional Suspense boundary.

import { Suspense } from 'react';
import SectionErrorBoundary from './SectionErrorBoundary';

export default function TabbedSectionOutlet({
  children,
  label,
  resetKey,
  fallback,
  variant = 'panel',
  onError,
  className = '',
}) {
  const content = fallback !== undefined
    ? <Suspense fallback={fallback}>{children}</Suspense>
    : children;

  return (
    <SectionErrorBoundary
      variant={variant}
      label={label}
      resetKey={resetKey}
      onError={onError}
      className={className}
    >
      {content}
    </SectionErrorBoundary>
  );
}
