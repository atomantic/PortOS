import { useState, useEffect, useCallback, useRef } from 'react';
import { getGitInfo, getBranches, getRemoteBranches, getBranchComparison } from '../../../../services/apiGit.js';

// The Git tab's repository reads: status/info, local + remote branch lists and
// the dev→base comparison. Lives above the panels because every panel mutates
// these lists, and a reload keeps the last good data on screen.
export default function useGitRepoData(repoPath) {
  const [gitInfo, setGitInfo] = useState(null);
  // A failed info read keeps the previous `gitInfo`; this says why it is stale.
  const [gitInfoError, setGitInfoError] = useState(null);
  const [loading, setLoading] = useState(false);
  const [branchComparison, setBranchComparison] = useState(null);
  const [branches, setBranches] = useState([]);
  // A failed branch read is kept apart from a repo that has no branches; a
  // refresh failure keeps the last good list on screen beside the error row.
  const [branchesError, setBranchesError] = useState(null);
  const [remoteBranchesError, setRemoteBranchesError] = useState(null);
  const [remoteBranches, setRemoteBranches] = useState([]);
  const [loadingRemote, setLoadingRemote] = useState(false);
  // The server could not reach origin, so the list is the last one it fetched.
  const [remoteBranchesStale, setRemoteBranchesStale] = useState(false);
  const [sourceRefreshKey, setSourceRefreshKey] = useState(0);

  // Monotonic generation counters: a slow remote or git read that settles
  // after a newer mutation, refresh, repoPath switch, or unmount must not
  // overwrite fresher state, surface stale errors, or clear newer loading flags.
  const gitGenRef = useRef(0);
  const remoteGenRef = useRef(0);

  // The data above belongs to one repoPath. Resetting during render, not in an
  // effect, means the first render with a new path never shows the old repo's data.
  const [dataRepoPath, setDataRepoPath] = useState(repoPath);
  if (dataRepoPath !== repoPath) {
    setDataRepoPath(repoPath);
    setGitInfo(null);
    setGitInfoError(null);
    setBranchComparison(null);
    setBranches([]);
    setBranchesError(null);
    setRemoteBranches([]);
    setRemoteBranchesError(null);
    setRemoteBranchesStale(false);
    setLoading(false);
    setLoadingRemote(false);
    // Reads still in flight for the previous path must not land on this one.
    gitGenRef.current += 1;
    remoteGenRef.current += 1;
  }

  const bumpSourceRefresh = useCallback(() => setSourceRefreshKey((key) => key + 1), []);

  const applyRemoteResult = useCallback((result) => {
    if (result?.error) {
      setRemoteBranchesError(result.error);
    } else if (result) {
      setRemoteBranchesError(null);
      setRemoteBranches(result.branches || []);
      setRemoteBranchesStale(result.fetched === false);
    }
  }, []);

  const loadGitData = useCallback(async (opts = {}) => {
    if (!repoPath) {
      setLoading(false);
      setLoadingRemote(false);
      return false;
    }
    const { includeRemote = true } = opts;
    const gitGen = ++gitGenRef.current;
    const remoteGen = includeRemote ? ++remoteGenRef.current : null;
    setLoading(true);
    if (includeRemote) setLoadingRemote(true);

    const promises = [
      getGitInfo(repoPath, { silent: true }).catch((error) => ({ error })),
      getBranches(repoPath, { silent: true }).catch((error) => ({ error }))
    ];
    if (includeRemote) {
      promises.push(getRemoteBranches(repoPath, { silent: true }).catch((error) => ({ error })));
    }

    const [infoResult, branchesResult, remoteResult] = await Promise.all(promises);

    if (includeRemote && remoteGen === remoteGenRef.current) {
      applyRemoteResult(remoteResult);
      setLoadingRemote(false);
    }

    if (gitGen !== gitGenRef.current) return false;

    // A failed info read keeps the last good info and comparison: both describe the same earlier read.
    const infoFailed = Boolean(infoResult.error);
    let comparison = null;
    if (!infoFailed && infoResult.baseBranch && infoResult.devBranch) {
      comparison = await getBranchComparison(repoPath, infoResult.baseBranch, infoResult.devBranch, { silent: true }).catch(() => null);
      if (gitGen !== gitGenRef.current) return false;
    }

    if (infoFailed) {
      setGitInfoError(infoResult.error);
    } else {
      setGitInfo(infoResult);
      setGitInfoError(null);
      setBranchComparison(comparison);
    }
    if (branchesResult?.error) {
      setBranchesError(branchesResult.error);
    } else {
      setBranchesError(null);
      setBranches(branchesResult?.branches || []);
    }
    setLoading(false);
    return true;
  }, [repoPath, applyRemoteResult]);

  // Local git mutations (push/sync/commit) change ahead/behind counts, so the
  // Repository sources card must re-fetch too.
  const loadGitInfo = useCallback(async () => {
    const applied = await loadGitData({ includeRemote: false });
    if (applied) bumpSourceRefresh();
  }, [loadGitData, bumpSourceRefresh]);

  const loadRemoteBranches = useCallback(async (opts = {}) => {
    if (!repoPath) return;
    const remoteGen = ++remoteGenRef.current;
    setLoadingRemote(true);
    const result = await getRemoteBranches(repoPath, { silent: true, ...opts }).catch((error) => ({ error }));
    if (remoteGen !== remoteGenRef.current) return;
    applyRemoteResult(result);
    setLoadingRemote(false);
  }, [repoPath, applyRemoteResult]);

  useEffect(() => {
    loadGitData({ includeRemote: true });
    return () => {
      gitGenRef.current += 1;
      remoteGenRef.current += 1;
    };
  }, [loadGitData]);

  return {
    gitInfo,
    gitInfoError,
    loading,
    branchComparison,
    branches,
    setBranches,
    branchesError,
    remoteBranches,
    setRemoteBranches,
    remoteBranchesError,
    remoteBranchesStale,
    loadingRemote,
    sourceRefreshKey,
    bumpSourceRefresh,
    loadGitData,
    loadGitInfo,
    loadRemoteBranches,
  };
}
