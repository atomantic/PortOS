// Wraps a tabbed section outlet in localized error isolation and an optional Suspense boundary.

import { Suspense } from 'react';
import SectionErrorBoundary from './SectionErrorBoundary';

// Stable component so a render-callback child executes inside SectionErrorBoundary
// (catching exceptions thrown during tab-body mapping/formatting) without remounting on re-renders.
function RenderCallback({ render }) {
  return render();
}

export default function TabbedSectionOutlet({
  children,
  label,
  resetKey,
  fallback,
  variant = 'panel',
  onError,
  className = '',
}) {
  const rendered = typeof children === 'function'
    ? <RenderCallback render={children} />
    : children;
  const content = fallback !== undefined
    ? <Suspense fallback={fallback}>{rendered}</Suspense>
    : rendered;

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
