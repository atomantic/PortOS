/** Applies the active theme after its palette and optional stylesheets are ready. */

import { useState, useCallback, useEffect, useRef } from 'react';
import {
  DEFAULT_THEME_ID,
  THEME_LIST,
  THEME_METADATA,
  getPairedThemeId,
  getThemeMeta,
  loadFullThemes,
  normalizeThemeId,
} from '../themes/themeCatalog';
import {
  safeReadJsonStorage,
  safeReadStorage,
  safeWriteJsonStorage,
  safeWriteStorage,
} from '../lib/safeStorage.js';
import { readShellBootstrap } from '../services/shellBootstrap.js';
import { getSettings, updateSettings } from '../services/apiAppShell.js';

const STORAGE_KEY = 'portos-theme';
const CACHE_KEY = 'portos-theme-cache';
const MODE_KEY = 'portos-theme-mode';
const EFFECTS_KEY = 'portos-theme-effects';
const COLOR_SCHEME_QUERY = '(prefers-color-scheme: dark)';
const CACHE_VERSION = typeof __BUILD_STAMP__ !== 'undefined' && __BUILD_STAMP__?.builtAt
  ? __BUILD_STAMP__.builtAt
  : null;

let cachedThemesModule = null;

const styleLoaders = {
  glass: () => import('../styles/themes/glass.css'),
  terminal: () => import('../styles/themes/terminal.css'),
  blueprint: () => import('../styles/themes/blueprint.css'),
  wizardry: () => import('../styles/themes/wizardry.css'),
  day: () => import('../styles/themes/day.css'),
};
// Pending imports are shared. An installed sheet can be activated synchronously.
const styles = new Map();

const stylesForTheme = ({ family, mode }) => [
  ...(Object.hasOwn(styleLoaders, family) ? [family] : []),
  ...(mode === 'day' ? ['day'] : []),
];

function loadStyle(name) {
  if (!styles.has(name)) {
    styles.set(name, styleLoaders[name]().then(() => {
      styles.set(name, true);
    }, error => {
      styles.delete(name);
      throw error;
    }));
  }
  return styles.get(name);
}

// Space-separated so index.css can key on html[data-port-theme-effects~="x"].
// Omitting the attribute turns every overlay and ambient effect off while the
// palette, typography, borders and shadows stay.
const applyEffects = (meta, enabled) => {
  const root = document.documentElement;
  if (enabled && meta.effects?.length) root.dataset.portThemeEffects = meta.effects.join(' ');
  else delete root.dataset.portThemeEffects;
};

const applyAttributes = (meta, effectsEnabled) => {
  const root = document.documentElement;
  root.dataset.portTheme = meta.id;
  root.dataset.portThemeFamily = meta.family;
  root.dataset.portThemeDensity = meta.density;
  root.dataset.portThemeMode = meta.mode;
  applyEffects(meta, effectsEnabled);
  root.style.colorScheme = meta.colorScheme ?? 'dark';
};

const applyVars = (vars) => {
  const style = document.documentElement.style;
  // A theme only declares the tokens it uses (the optional --port-fx-* effect
  // tokens especially), and an inline property on <html> outlives a theme
  // switch — so drop every --port-* the next theme does not declare, or Kestrel
  // Neon's multiply-blend scanlines would still tint Classic Midnight after the
  // user switched away. Read off the DOM rather than remembered, so it also
  // clears what an earlier bundle left behind.
  for (const prop of Array.from(style)) {
    if (prop.startsWith('--port-') && !(prop in vars)) style.removeProperty(prop);
  }
  for (const [prop, value] of Object.entries(vars)) {
    style.setProperty(prop, value);
  }
};

const clearThemeInlineVars = () => {
  const style = document.documentElement.style;
  for (const prop of Array.from(style)) {
    if (prop.startsWith('--port-')) style.removeProperty(prop);
  }
};

const readThemeCache = (id) => {
  const cached = safeReadJsonStorage(CACHE_KEY, null);
  if (
    !cached
    || typeof cached !== 'object'
    || cached.id !== id
    || !cached.vars
    || typeof cached.vars !== 'object'
    || Array.isArray(cached.vars)
  ) {
    return null;
  }
  return cached.version === CACHE_VERSION ? cached.vars : null;
};

const applyTheme = ({ meta, vars, cache }, effectsEnabled) => {
  if (vars) applyVars(vars);
  else clearThemeInlineVars();
  applyAttributes(meta, effectsEnabled);
  if (cache) safeWriteJsonStorage(CACHE_KEY, { id: meta.id, version: CACHE_VERSION, vars });
  return meta.id;
};

const prepareFromManifest = (meta) => {
  const { colors, tokens } = cachedThemesModule.getTheme(meta.id);
  return { meta, vars: { ...colors, ...tokens }, cache: true };
};

function readyTheme(meta) {
  if (!stylesForTheme(meta).every(name => styles.get(name) === true)) return null;
  if (cachedThemesModule) return prepareFromManifest(meta);
  const vars = readThemeCache(meta.id);
  return vars || meta.id === DEFAULT_THEME_ID ? { meta, vars } : null;
}

async function loadTheme(meta) {
  const vars = readThemeCache(meta.id);
  const palette = vars || cachedThemesModule
    ? null
    : loadFullThemes().then((mod) => { cachedThemesModule = mod; });
  await Promise.all([palette, ...stylesForTheme(meta).map(loadStyle)]);
  return cachedThemesModule ? prepareFromManifest(meta) : { meta, vars };
}

const loadStoredThemeId = () => {
  const saved = safeReadStorage(STORAGE_KEY);
  const normalized = normalizeThemeId(saved);
  if (saved && saved !== normalized) safeWriteStorage(STORAGE_KEY, normalized);
  return normalized;
};

// Absent or unreadable storage means on, the theme's own default look.
const loadStoredThemeEffects = () => safeReadStorage(EFFECTS_KEY) !== 'false';

const loadStoredThemeMode = () => safeReadStorage(MODE_KEY) === 'system' ? 'system' : 'manual';

const resolveThemeId = (id, mode) => {
  const theme = getThemeMeta(id);
  if (mode !== 'system' || !window.matchMedia) return theme.id;
  const dark = window.matchMedia(COLOR_SCHEME_QUERY).matches;
  return theme.mode === (dark ? 'night' : 'day') ? theme.id : getPairedThemeId(theme.id);
};

/**
 * Start loading the saved non-default theme palette and scoped CSS in parallel
 * with shell bootstrap before React renders, eliminating the serial cold-boot wait.
 */
export function preloadSavedTheme() {
  const meta = getThemeMeta(resolveThemeId(loadStoredThemeId(), loadStoredThemeMode()));
  if (!readyTheme(meta)) {
    void loadTheme(meta).catch(() => {});
  }
}

export default function useTheme() {
  const [initialThemeMode] = useState(loadStoredThemeMode);
  const [initialThemeId] = useState(() => resolveThemeId(loadStoredThemeId(), initialThemeMode));
  const [initialThemeEffects] = useState(loadStoredThemeEffects);
  const [themeMode, setActiveThemeMode] = useState(initialThemeMode);
  const [themeEffects, setActiveThemeEffects] = useState(initialThemeEffects);
  const effectsRef = useRef(initialThemeEffects);
  const effectsPickedRef = useRef(false);
  const [themeId, setThemeId] = useState(() => {
    const ready = readyTheme(getThemeMeta(initialThemeId));
    if (ready) return applyTheme(ready, initialThemeEffects);
    // Paint the remembered backdrop while the app waits for its scoped rules.
    const vars = readThemeCache(initialThemeId);
    if (vars) applyVars(vars);
    return null;
  });
  const applySeqRef = useRef(0);
  const previewSeqRef = useRef(0);
  const previewIdRef = useRef(null);
  const userPickedRef = useRef(false);
  const requestedThemeRef = useRef({ id: initialThemeId, mode: initialThemeMode });
  const appliedThemeRef = useRef(requestedThemeRef.current);
  const pendingSyncRef = useRef(false);
  const syncTailRef = useRef(Promise.resolve());

  const applyTransient = useCallback((id, shouldApply) => {
    const meta = getThemeMeta(id);
    const commit = ({ vars }) => {
      if (!shouldApply()) return;
      if (vars) applyVars(vars);
      else clearThemeInlineVars();
      applyAttributes(meta, effectsRef.current);
    };
    const ready = readyTheme(meta);
    if (ready) {
      commit(ready);
      return;
    }
    void loadTheme(meta).then(commit).catch(() => {});
  }, []);

  const previewTheme = useCallback((id) => {
    const meta = getThemeMeta(id);
    const seq = ++previewSeqRef.current;
    previewIdRef.current = meta.id;
    applyTransient(meta.id, () => previewSeqRef.current === seq && previewIdRef.current === meta.id);
  }, [applyTransient]);

  const clearPreview = useCallback(() => {
    if (previewIdRef.current === null) return;
    const seq = ++previewSeqRef.current;
    previewIdRef.current = null;
    const targetId = appliedThemeRef.current.id;
    applyTransient(targetId, () => previewSeqRef.current === seq && previewIdRef.current === null);
  }, [applyTransient]);

  const activate = useCallback((id, shouldApply, afterApply) => {
    const meta = getThemeMeta(id);
    const commit = (prepared) => {
      if (!shouldApply()) return;
      previewSeqRef.current++;
      previewIdRef.current = null;
      setThemeId(applyTheme(prepared, effectsRef.current));
      afterApply?.();
    };
    const ready = readyTheme(meta);
    if (ready) {
      commit(ready);
      return Promise.resolve();
    }
    return loadTheme(meta).then(commit);
  }, []);

  const requestTheme = useCallback((id, mode, userPicked = false) => {
    if (userPicked) {
      userPickedRef.current = true;
      pendingSyncRef.current = true;
    }
    const targetSeq = ++applySeqRef.current;
    const normalized = resolveThemeId(id, mode);
    requestedThemeRef.current = { id: normalized, mode };
    return activate(
      normalized,
      () => applySeqRef.current === targetSeq,
      () => {
        appliedThemeRef.current = requestedThemeRef.current;
        setActiveThemeMode(mode);
        safeWriteStorage(STORAGE_KEY, normalized);
        safeWriteStorage(MODE_KEY, mode);
        // OS changes are local to this browser. Only explicit preferences are
        // synced, even if a system change supersedes a still-loading user pick.
        if (pendingSyncRef.current) {
          pendingSyncRef.current = false;
          syncTailRef.current = syncTailRef.current
            .then(() => updateSettings({ theme: normalized, themeMode: mode }, { silent: true }))
            .catch(() => console.warn('⚠️ Theme sync to server failed'));
        }
      },
    ).catch(err => {
      if (applySeqRef.current !== targetSeq) return;
      requestedThemeRef.current = appliedThemeRef.current;
      pendingSyncRef.current = false;
      console.warn(`⚠️ Theme could not load: ${err.message}`);
    });
  }, [activate]);

  // The attribute is derived from the applied theme, so a toggle before the first
  // theme finishes loading only records the preference; applyTheme honors it.
  const commitEffects = useCallback((enabled) => {
    effectsRef.current = enabled;
    setActiveThemeEffects(enabled);
    safeWriteStorage(EFFECTS_KEY, String(enabled));
    const applied = document.documentElement.dataset.portTheme;
    if (applied) applyEffects(getThemeMeta(applied), enabled);
  }, []);

  useEffect(() => {
    let cancelled = false;
    const initialSeq = applySeqRef.current;
    const boot = activate(initialThemeId, () => !cancelled && applySeqRef.current === initialSeq)
      .catch(err => {
        if (cancelled || applySeqRef.current !== initialSeq) return;
        console.warn(`⚠️ Saved theme could not load, using the default theme: ${err.message}`);
        requestedThemeRef.current = { id: DEFAULT_THEME_ID, mode: initialThemeMode };
        appliedThemeRef.current = requestedThemeRef.current;
        setThemeId(applyTheme({ meta: getThemeMeta(DEFAULT_THEME_ID) }, effectsRef.current));
      });

    Promise.all([boot, readShellBootstrap('settings', () => getSettings({ silent: true }), 'theme')])
      .then(([, settings]) => {
        if (cancelled) return;
        if (typeof settings?.themeEffects === 'boolean' && !effectsPickedRef.current) {
          commitEffects(settings.themeEffects);
        }
        if (userPickedRef.current) return;
        const requested = requestedThemeRef.current;
        const mode = ['manual', 'system'].includes(settings?.themeMode) ? settings.themeMode : requested.mode;
        const id = resolveThemeId(settings?.theme || requested.id, mode);
        if (id === requested.id && mode === requested.mode) return;
        return requestTheme(id, mode);
      })
      .catch((err) => {
        if (cancelled || err.code === 'AUTH_REQUIRED') return;
        console.warn(`⚠️ Theme settings could not be applied: ${err.message}`);
      });
    return () => {
      cancelled = true;
      applySeqRef.current++;
    };
  }, [activate, commitEffects, initialThemeId, initialThemeMode, requestTheme]);

  useEffect(() => {
    if (themeMode !== 'system' || !window.matchMedia) return;
    const media = window.matchMedia(COLOR_SCHEME_QUERY);
    const followSystem = () => {
      const { id, mode } = requestedThemeRef.current;
      if (mode === 'system' && resolveThemeId(id, mode) !== id) {
        void requestTheme(id, mode);
      }
    };
    media.addEventListener('change', followSystem);
    followSystem();
    return () => media.removeEventListener('change', followSystem);
  }, [themeMode, requestTheme]);

  const setTheme = useCallback((id) => {
    void requestTheme(id, 'manual', true);
  }, [requestTheme]);

  const selectFamily = useCallback((id) => {
    void requestTheme(id, requestedThemeRef.current.mode, true);
  }, [requestTheme]);

  const setThemeEffects = useCallback((enabled) => {
    effectsPickedRef.current = true;
    commitEffects(enabled);
    syncTailRef.current = syncTailRef.current
      .then(() => updateSettings({ themeEffects: enabled }, { silent: true }))
      .catch(() => console.warn('⚠️ Theme effects sync to server failed'));
  }, [commitEffects]);

  const setThemeMode = useCallback((mode) => {
    void requestTheme(requestedThemeRef.current.id, mode, true);
  }, [requestTheme]);

  const toggleMode = useCallback(() => {
    const { id } = requestedThemeRef.current;
    const paired = getPairedThemeId(id);
    if (paired !== id) setTheme(paired);
  }, [setTheme]);

  return { themeId, theme: THEME_METADATA[themeId], themeList: THEME_LIST, themeMode, setThemeMode, themeEffects, setThemeEffects, setTheme, selectFamily, toggleMode, previewTheme, clearPreview };
}
