/** Why a render is held after a failed cast-guide read, with the way to fix it in place. */
export const castGuidesNotice = (onRetry, consequence) => ({
  id: 'cast-guides', tone: 'warning', text: `Cast guides could not be loaded, so ${consequence} will not render.`,
  action: { label: 'Retry', onClick: onRetry },
});
