// `useRecordTitle(record?.name)`: detail pages publish the record's name once known.
//
// The tab title reads `<record> · <page> · PortOS` and the sidebar's Recent/Pinned rows show
// the name instead of only the parent page. Absent or blank names publish nothing.
import { useEffect } from 'react';
import { useLocation } from '../lib/router/index.js';
import { setRecordTitle } from '../lib/recordTitles.js';

export default function useRecordTitle(title) {
  const { pathname } = useLocation();
  useEffect(() => {
    setRecordTitle(pathname, title);
  }, [pathname, title]);
}
