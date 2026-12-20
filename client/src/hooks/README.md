# client/src/hooks/ — React state and lifecycle hooks

Stateful hooks for pages and components. Pure helpers belong in `client/src/lib/`, and network or
socket clients in `client/src/services/`.

**Before adding a hook, search the catalog first.** Several domains already have a `use<Domain>` hook.

```
node scripts/lib-catalog.js <term> --dir client/src/hooks
```

## Naming

| Pattern | Holds |
| --- | --- |
| `use<Domain>.js` | A domain's state and actions (`useCatalogPlaces`, `useMediaAnnotations`), built on the service client for that domain. |
| `useSocket*.js` | Socket subscriptions: resource reads, single events and room subscriptions. |
| `useKeyboard*.js`, `useKeyCapture.js` | Keyboard shortcut registration and capture-phase key claims. |
| `*.test.js(x)` | Colocated specs for the hook beside them. |

## Core primitives

| Hook | Use it for |
| --- | --- |
| `useSocketResource.js` | An initial read plus socket-event, reconnect and tab-show reconciliation. Use it for reads. |
| `useSocketEvent.js` | A socket payload or connection lifecycle event, with an optional reconcile callback. |
| `useAutoRefetch.js` | The sanctioned interval refetch, single-flight per instance. Use only where polling is the contract. |
| `useLatestRequest.js` | `begin()` and `isCurrent()`, so a stale async response never overwrites a newer one. |
| `useKeyCapture.js` | A capture-phase window key listener whose handler claims the event by returning `true`. |

Realtime and polling rules: `client/src/AGENTS.md` and the [realtime contract](../../../docs/UX_DESIGN_GUIDE.md#realtime-updates-not-polling).
