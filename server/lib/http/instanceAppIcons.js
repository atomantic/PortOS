/** Defines the bundled per-instance app icon choices and their browser asset URLs. */
export const INSTANCE_APP_ICONS = Object.freeze([
  { id: 'classic', label: 'Classic' },
  { id: 'amber', label: 'Amber Core' },
  { id: 'jade', label: 'Jade Circuit' },
  { id: 'violet', label: 'Violet Orbit' },
]);

export const instanceAppIconIds = INSTANCE_APP_ICONS.map(({ id }) => id);
export const resolveInstanceAppIcon = (value) => instanceAppIconIds.includes(value) ? value : INSTANCE_APP_ICONS[0].id;

const CLASSIC_ASSETS = {
  'favicon.png': '/icon-192.png',
  'apple-touch-icon.png': '/apple-touch-icon.png',
  'icon-192.png': '/icon-192.png',
  'icon-512.png': '/icon-512.png',
};

export function instanceAppIconAsset(value, file) {
  const icon = resolveInstanceAppIcon(value);
  return icon === 'classic' ? CLASSIC_ASSETS[file] : `/app-icons/${icon}/${file}`;
}
