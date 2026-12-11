// Renders the PortOS logo or mark with size, className, and ariaLabel.

import { useContext } from 'react';
import { instanceAppIconAsset, resolveInstanceAppIcon } from '../../../server/lib/http/instanceAppIcons.js';
import InstanceAppIconContext from './InstanceAppIconContext.js';

export function PortOSMark({ size = 24, className = '', ariaLabel = null, src = '/portos-logo.png' }) {
  return (
    <img
      src={src}
      alt={ariaLabel || ''}
      aria-hidden={ariaLabel ? undefined : 'true'}
      className={`block object-contain ${className}`.trim()}
      draggable="false"
      style={{
        width: size,
        height: size,
        minWidth: size,
        minHeight: size,
        borderRadius: Math.max(4, Math.round(size * 0.22)),
      }}
    />
  );
}

export default function Logo({ size = 24, className = '', ariaLabel = 'PortOS logo' }) {
  const { icon } = useContext(InstanceAppIconContext);
  const id = resolveInstanceAppIcon(icon);
  const src = id === 'classic' ? undefined : instanceAppIconAsset(id, 'apple-touch-icon.png');
  return <PortOSMark size={size} className={className} ariaLabel={ariaLabel} src={src} />;
}
