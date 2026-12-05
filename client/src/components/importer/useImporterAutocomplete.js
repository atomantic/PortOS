import { useCallback, useEffect, useMemo, useRef } from 'react';
import { resolveImporterDeepLink } from '../../lib/importerDeepLink';
import { listUniverseSummaries } from '../../services/apiUniverseBuilder.js';
import { listPipelineSeriesSummaries } from '../../services/apiPipeline.js';
import useListResource from '../../hooks/useListResource';

// Existing universes + series power the intake autocomplete: the importer
// matches the typed universe/series by name (case-insensitive), so surfacing
// the real records lets the user land an exact match instead of guessing the
// spelling. Also applies a `?universeId=…&seriesId=…` (or name-param)
// deep-link once after the lists load.
export function useImporterAutocomplete({ intake, setIntake, searchParams }) {
  const fetchUniverses = useCallback(() => listUniverseSummaries({ silent: true }), []);
  const universesResource = useListResource(fetchUniverses);
  const fetchSeries = useCallback(() => listPipelineSeriesSummaries({ silent: true }), []);
  const seriesResource = useListResource(fetchSeries);
  const { items: universes } = universesResource;
  const { items: allSeries } = seriesResource;
  const listsLoaded = universesResource.state !== 'loading' && seriesResource.state !== 'loading';

  // Apply a `?universeId=…&seriesId=…` (or name-param) deep-link exactly once,
  // after the lists load so ids can resolve to names. Guarded by a ref so a
  // later list refresh or param change can't clobber what the user has since
  // typed.
  const deepLinkAppliedRef = useRef(false);
  useEffect(() => {
    if (deepLinkAppliedRef.current || !listsLoaded) return;
    deepLinkAppliedRef.current = true;
    const { universeName, seriesName } = resolveImporterDeepLink({
      universeId: searchParams.get('universeId'),
      seriesId: searchParams.get('seriesId'),
      universeName: searchParams.get('universe'),
      seriesName: searchParams.get('series'),
      universes,
      series: allSeries,
    });
    if (!universeName && !seriesName) return;
    setIntake((prev) => ({
      ...prev,
      ...(universeName ? { universeName } : {}),
      ...(seriesName ? { seriesName } : {}),
    }));
  }, [listsLoaded, searchParams, universes, allSeries, setIntake]);

  // The importer matches by name, so derive the matched universe straight from
  // the typed name rather than tracking a separate "selected id" that could
  // drift out of sync with the input. The matched id scopes the series
  // autocomplete to that universe (series names are matched within a universe).
  const universeMatch = useMemo(() => {
    const lower = intake.universeName.trim().toLowerCase();
    if (!lower) return null;
    return universes.find((u) => (u.name || '').trim().toLowerCase() === lower) || null;
  }, [universes, intake.universeName]);
  const universeSeries = useMemo(
    () => (universeMatch ? allSeries.filter((s) => s.universeId === universeMatch.id) : []),
    [allSeries, universeMatch],
  );
  const seriesMatch = useMemo(() => {
    const lower = intake.seriesName.trim().toLowerCase();
    if (!lower) return null;
    return universeSeries.find((s) => (s.name || '').trim().toLowerCase() === lower) || null;
  }, [universeSeries, intake.seriesName]);

  // Combobox option shapes. Memoized so a stable array identity reaches the
  // child instead of a fresh `.map()` allocation on every keystroke-driven
  // render. Universes prefer a logline subtitle, falling back to the starter
  // prompt; series only carry a logline.
  const universeItems = useMemo(
    () => universes.map((u) => ({ id: u.id, name: u.name, subtitle: u.logline || u.starterPrompt || '' })),
    [universes],
  );
  const seriesItems = useMemo(
    () => universeSeries.map((s) => ({ id: s.id, name: s.name, subtitle: s.logline || '' })),
    [universeSeries],
  );

  return {
    universesResource,
    seriesResource,
    universeMatch,
    seriesMatch,
    universeItems,
    seriesItems,
  };
}
