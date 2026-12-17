// Read the same bounded Writers Room library pages in the editor and Film.

import { listWritersRoomWorks } from '../services/apiWritersRoom.js';
import { usePagedCollection } from './usePagedCollection.js';

const fetchWorks = ({ cursor, signal }) => listWritersRoomWorks({ limit: 50, cursor }, { signal, silent: true });

export default function useWritingLibrary() {
  return usePagedCollection(fetchWorks);
}
