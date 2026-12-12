/**
 * Music video projects for the Create > Music Video grandchildren (built on `useFocusRefreshedList`,
 * reloads on `music-video:project:changed`).
 *
 * Use when: The sidebar music-video projects section.
 */

import { listMusicVideoProjectNames } from '../services/apiNavNames.js';
import { useFocusRefreshedList } from '../hooks/useFocusRefreshedList.js';

const MUSIC_VIDEO_EVENTS = ['music-video:project:changed'];

export function useSidebarMusicVideos(enabled = true) {
  return useFocusRefreshedList(listMusicVideoProjectNames, 'music-videos', MUSIC_VIDEO_EVENTS, enabled);
}
