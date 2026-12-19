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

const applyAttributes = (meta) => {
  const root = document.documentElement;
  root.dataset.portTheme = meta.id;
  root.dataset.portThemeFamily = meta.family;
  root.dataset.portThemeDensity = meta.density;
  root.dataset.portThemeMode = meta.mode;
  // Space-separated so index.css can key on html[data-port-theme-effects~="x"].
  if (meta.effects?.length) root.dataset.portThemeEffects = meta.effects.join(' ');
  else delete root.dataset.portThemeEffects;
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

const applyTheme = ({ meta, vars, cache }) => {
  if (vars) applyVars(vars);
  else clearThemeInlineVars();
  applyAttributes(meta);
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

/**
 * Start loading the saved non-default theme palette and scoped CSS in parallel
 * with shell bootstrap before React renders, eliminating the serial cold-boot wait.
 */
export function preloadSavedTheme() {
  const meta = getThemeMeta(loadStoredThemeId());
  if (!readyTheme(meta)) {
    void loadTheme(meta).catch(() => {});
  }
}

export default function useTheme() {
  const [initialThemeId] = useState(loadStoredThemeId);
  const [themeId, setThemeId] = useState(() => {
    const ready = readyTheme(getThemeMeta(initialThemeId));
    if (ready) return applyTheme(ready);
    // Paint the remembered backdrop while the app waits for its scoped rules.
    const vars = readThemeCache(initialThemeId);
    if (vars) applyVars(vars);
    return null;
  });
  const applySeqRef = useRef(0);
  const userPickedRef = useRef(false);
  const requestedThemeRef = useRef(initialThemeId);

  const activate = useCallback((id, shouldApply, afterApply) => {
    const meta = getThemeMeta(id);
    const commit = (prepared) => {
      if (!shouldApply()) return;
      setThemeId(applyTheme(prepared));
      afterApply?.();
    };
    const ready = readyTheme(meta);
    if (ready) {
      commit(ready);
      return Promise.resolve();
    }
    return loadTheme(meta).then(commit);
  }, []);

  useEffect(() => {
    let cancelled = false;
    const initialSeq = applySeqRef.current;
    const boot = activate(initialThemeId, () => !cancelled && applySeqRef.current === initialSeq)
      .catch(err => {
        if (cancelled || applySeqRef.current !== initialSeq) return;
        console.warn(`⚠️ Saved theme could not load, using the default theme: ${err.message}`);
        requestedThemeRef.current = DEFAULT_THEME_ID;
        setThemeId(applyTheme({ meta: getThemeMeta(DEFAULT_THEME_ID) }));
      });

    Promise.all([boot, readShellBootstrap('settings', () => getSettings({ silent: true }), 'theme')])
      .then(([, settings]) => {
        if (cancelled || userPickedRef.current) return;
        const serverTheme = settings?.theme ? normalizeThemeId(settings.theme) : null;
        const currentSaved = normalizeThemeId(safeReadStorage(STORAGE_KEY));
        if (!serverTheme || serverTheme === currentSaved) return;
        const targetSeq = ++applySeqRef.current;
        return activate(
          serverTheme,
          () => !cancelled && !userPickedRef.current && applySeqRef.current === targetSeq,
          () => {
            requestedThemeRef.current = serverTheme;
            safeWriteStorage(STORAGE_KEY, serverTheme);
          },
        );
      })
      .catch((err) => {
        if (cancelled || err.code === 'AUTH_REQUIRED') return;
        console.warn(`⚠️ Theme settings could not be applied: ${err.message}`);
      });
    return () => {
      cancelled = true;
      applySeqRef.current++;
    };
  }, [activate, initialThemeId]);

  const setTheme = useCallback((id) => {
    userPickedRef.current = true;
    const targetSeq = ++applySeqRef.current;
    const normalized = normalizeThemeId(id);
    requestedThemeRef.current = normalized;
    void activate(
      normalized,
      () => applySeqRef.current === targetSeq,
      () => {
        safeWriteStorage(STORAGE_KEY, normalized);
        updateSettings({ theme: normalized }, { silent: true })
          .catch(() => console.warn('⚠️ Theme sync to server failed'));
      },
    ).catch(err => {
      if (applySeqRef.current !== targetSeq) return;
      requestedThemeRef.current = themeId;
      console.warn(`⚠️ Theme could not load: ${err.message}`);
    });
  }, [activate, themeId]);

  const toggleMode = useCallback(() => {
    const requested = requestedThemeRef.current;
    const paired = getPairedThemeId(requested);
    if (paired !== requested) setTheme(paired);
  }, [setTheme]);

  return { themeId, theme: THEME_METADATA[themeId], themeList: THEME_LIST, setTheme, toggleMode };
}
