// App.jsx mounts each multi-page domain as `<Route path="x/*" element={<XRoutes />} />`,
// a lazy module under routes/ that declares its own page imports and relative
// <Route>s. Route-inventory guards were written against the flat App.jsx route
// table, so this folds every module back into it: the mount line becomes the
// module's routes with the `x/` prefix restored (an `index` route becomes the bare
// prefix), its pathless shell routes stay as written, and its lazy page imports
// are appended at module scope.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const MOUNT = /^(\s*)<Route path="([^"]+)\/\*" element=\{<(\w+Routes)\s*\/>\} \/>$/;

export function expandRouteModules(appSource, srcRoot) {
  const imports = [];
  const expanded = appSource.split('\n').flatMap((line) => {
    const mount = line.match(MOUNT);
    if (!mount) return [line];
    const [, indent, prefix, component] = mount;
    const lines = readFileSync(join(srcRoot, 'routes', `${component}.jsx`), 'utf8').split('\n');
    const start = lines.findIndex((l) => l.trim() === '<Routes>');
    const end = lines.findIndex((l) => l.trim() === '</Routes>');
    if (start < 0 || end < 0) throw new Error(`${component}.jsx has no <Routes> body`);
    for (const l of lines) if (/^const \w+ = lazyWithReload\(/.test(l)) imports.push(l.replace("import('../", "import('./"));
    // The module's NotFound fallback duplicates App's own catch-all, so it is dropped.
    return lines.slice(start + 1, end).filter((l) => !/^\s*<Route path="\*"/.test(l)).map((l) => indent + l.trim()
      .replace(/^<Route (?:index|path="\/"|path=")/, (head) => (head === '<Route index' || head === '<Route path="/"' ? `<Route path="${prefix}"` : `<Route path="${prefix}/`)));
  });
  return [...imports, ...expanded].join('\n');
}

export function readExpandedApp(srcRoot) {
  return expandRouteModules(readFileSync(join(srcRoot, 'App.jsx'), 'utf8'), srcRoot);
}
