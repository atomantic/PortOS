// The server resolves these boot URLs at request time. The staged client
// build validates the bundled Classic files the routes fall back to.
export const INSTANCE_APP_ICON_ROUTE = '/instance-icon';
export const instanceAppIconBootAssets = new Map([
  [`${INSTANCE_APP_ICON_ROUTE}/favicon.png`, '/icon-192.png'],
  [`${INSTANCE_APP_ICON_ROUTE}/apple-touch-icon.png`, '/apple-touch-icon.png'],
  [`${INSTANCE_APP_ICON_ROUTE}/manifest.json`, '/manifest.json'],
]);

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
  'favicon.png': instanceAppIconBootAssets.get(`${INSTANCE_APP_ICON_ROUTE}/favicon.png`),
  'apple-touch-icon.png': instanceAppIconBootAssets.get(`${INSTANCE_APP_ICON_ROUTE}/apple-touch-icon.png`),
  'icon-192.png': '/icon-192.png',
  'icon-512.png': '/icon-512.png',
};

export function instanceAppIconAsset(value, file) {
  const icon = resolveInstanceAppIcon(value);
  return icon === 'classic' ? CLASSIC_ASSETS[file] : `/app-icons/${icon}/${file}`;
}
