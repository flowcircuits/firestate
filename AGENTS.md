# Firestate Agent Guide

This file is the repo-level operating manual for coding agents. Read it before
changing code.

## What This Package Is

Firestate is a TypeScript library for using Cloud Firestore from React with
real-time listeners, optimistic local state, debounced writes, undo/redo, sync
state tracking, and optional Zod validation.

The recommended application API is registry-based, scoped **one
`createFirestate` call per resource** (a document or collection), each in its
own module alongside its schema and slice-hooks:

```ts
// firestore/tasks.ts
import { z } from 'zod'
import { createFirestate, col } from '@hvakr/firestate'

const TaskSchema = z.object({ title: z.string(), completed: z.boolean() })
const tasks = col({ path: 'taskLists/{listId}/tasks', schema: TaskSchema })

export const { useTasks, useTasksSyncStatus, useTaskById } = createFirestate({
    tasks,            // → useTasks (sync-agnostic handle) + useTasksSyncStatus + useTasksLoadingStatus
    taskById: tasks.select((s, p: { id: string }) => s.data[p.id]), // → useTaskById (slice; no status hooks)
})
```

`createFirestate` is a per-resource hook factory, not an app-global registry:
sharing is keyed by definition identity, so a resource's base hook and all its
`.select` slices must go through the SAME call to share one subscription, while
separate resources are separate calls (and correctly independent). See the
shared-subscription contract below.

The lower-level API is `defineDocument` / `defineCollection` plus
`useDocument` / `useCollection`. Use it for custom path derivation, non-React
usage, or plain TypeScript shapes without Zod validation.

## Commands

Use pnpm.

```bash
pnpm install
pnpm typecheck
pnpm test
pnpm build
pnpm check:firebase-10
```

CI runs `pnpm typecheck`, `pnpm build`, `pnpm test`, and `pnpm check:firebase-10`
on Node 22. `check:firebase-10` packs the package and type-checks
`compat/firebase-10/consumer.ts` against firebase@10.0.0, the floor of the peer
range, with `skipLibCheck: false`.

## Source Map

`src/` is organized by layer: `core/` (subscription engine + store), `react/`
(hooks + providers), `registry/` (public registry API + definition helpers),
`utils/` (framework-agnostic utilities). `index.ts` and `types.ts` stay at the
root. Tests live next to their source; cross-module integration tests and the
test harness live in `src/__tests__/`.

- `src/index.ts` - public exports. Update this when adding public API.
- `src/types.ts` - public state, handle, definition, undo, and config types.
- `src/registry/firestate.ts` - registry API: `createFirestate`, `doc`, `col`,
  path template validation, generated hook typing.
- `src/registry/schema.ts` - lower-level definition helpers.
- `src/react/hooks.ts` - React hooks and `useSyncExternalStore` integration.
- `src/react/provider.tsx` - React providers and unsaved-changes hook.
- `src/core/store.ts` - shared Firestore config, undo manager, global sync
  state, error reporting.
- `src/core/document.ts` - single-document subscription, optimistic state, set,
  update, delete, sync, conflict rebase.
- `src/core/collection.ts` - collection subscription, add, update, remove,
  batched sync, lazy loading.
- `src/core/shared-subscription.ts` - per-store, per-definition registry that
  ref-counts subscriptions keyed by `(path, doc id / query)` so every hook on
  the same resource shares one listener and one state. `readOnly` is a per-handle
  capability layered on top, not part of the key. The hooks resolve a shared
  instance through here instead of constructing their own.
- `src/utils/diff.ts` - Firestore-aware diff, flattening, cloning, equality
  helpers.
- `src/utils/undo.ts` - framework-agnostic undo manager.
- `src/__tests__/test-harness.ts` - deterministic Firestore mock for tests.
- `examples/react-tasks/` - runnable React + Firebase example.

## Behavioral Contracts

Preserve these unless the task explicitly changes them.

- The registry API requires Zod schemas. `doc()` and `col()` infer data types
  from `schema` and infer hook params from `{name}` placeholders in `path`.
- `defineDocument` and `defineCollection` keep the plain TypeScript escape
  hatch. Their `schema` field is optional.
- Schemas are validation guards only. Firestate calls `schema.parse(...)` on
  full writes (`document.set`, `collection.add`) but stores the caller's
  original object. Do not store the parsed result unless intentionally changing
  this contract.
- Partial `update(diff)` and `replaceAt(path, value)` calls are not
  Zod-validated because they write part of a document and may include
  Firestore sentinels such as `serverTimestamp()`, `arrayUnion()`, or
  `deleteField()`.
- Document `update()` requires existing current data. Use `set()` to create or
  replace a document.
- Collection `add`, `update`, and `remove` require the first snapshot. They
  bail before the initial snapshot to avoid clobbering unknown server fields.
- `enabled: false` on hooks must not resolve paths or create subscriptions. It
  returns stable no-op handles.
- `queryConstraints` are keyed by *semantic query identity*, not by array
  reference. Never hand-roll a deep compare of `QueryConstraint` objects — they
  are opaque. `useCollection` builds the query and compares it with Firestore's
  `queryEqual`, so a fresh array producing the same query does not rebuild the
  listener; only a real change to the query (or `path`) does. `readOnly` is not
  part of the listener key (see the shared-subscription contract below).
  Callers therefore do not need to memoize `queryConstraints` for correctness.
- `useSyncExternalStore` snapshots and handles must have stable identity between
  changes. Do not rebuild snapshots on every `getSnapshot()` call.
- A hook `selector` receives the resource's full observable state
  (`DocumentState`/`CollectionState` — `data`, `isLoading`, `isLoaded`,
  `isSynced`, `error`, and a collection's `isActive`) and returns the slice that
  drives re-renders; the hook gates purely on that slice (default value-based
  `valuesEqualForNoOp`, or a supplied `isEqual`). A selected handle exposes ONLY
  that slice as `data` plus the writer surface
  (`update`/`replaceAt`/`set`/`delete`/`add`/`remove`/`load`/`sync`) and `ref` — status
  fields are absent unless the selector folds them in, so a status flip the
  selector ignores (e.g. `isSynced` churning on a save) cannot re-render it.
  Writers/`ref` are read from the subscription's handle (the snapshot is the
  state; the handle is read separately), not from the memoized selection.
- Every method on a hook's handle (`update`/`replaceAt`/`set`/`delete`/`add`/
  `remove`/`load`/`sync`) looks up the facade's *current* subscription when it is
  called, not when the hook renders, and keeps one identity per resolved
  `shared` facade (safe in `useCallback`/`useEffect` deps). The facade can switch
  subscriptions after render — `acquire()` adopts a sibling's committed entry,
  or rebuilds a stopped one after refCount hit 0 — and a value-equal slice never
  re-runs the handle memo. Methods copied at render time therefore wrote into an
  abandoned subscription, which dropped the write for want of a snapshot
  (HSF-1642). Never copy methods off `getHandle()` into the returned handle.
- A hook called WITHOUT a selector returns the **sync-agnostic default handle**:
  `{ data, isLoaded, error, ...writers, ref }` for a document, plus `isActive`
  for a collection. It deliberately drops `isSynced` (and `isLoading`, folded
  into `isLoaded` = `!isLoading` for docs, `isActive && !isLoading` for cols), so
  the autosave `isSynced` flip cannot re-render a plain data reader — the common
  "just render the record" path is the cheap default. `DocumentState`/
  `CollectionState` still carry every raw flag for selectors. Save/load state is
  opt-in via the per-resource status hooks below.
- `createFirestate` generates, for each **base** doc/col entry `K`,
  `use{K}SyncStatus` (`{ isSynced, isSaving }`) and `use{K}LoadingStatus`
  (`{ isLoading, isLoaded }`) beside the data hook. `.select` (derived) entries
  do NOT get status hooks — a slice's status is the resource's. The status hooks
  are thin readers over `useDocument`/`useCollection` with a fixed read-only
  selector, so they resolve the SAME shared entry (no extra listener) and read
  the same optimistic state; collection status hooks take `queryConstraints` and
  must match the data hook's query to share its listener. The provider-scoped
  aggregate `useIsSynced()` is unchanged and orthogonal (all resources at once).
- A registry entry's `.select(selector, { isEqual? })` derives a **named
  slice-hook** that shares the entry's schema/path (declared once) and becomes a
  flat sibling in the generated API, named by its registry key. The selector is
  `(state, params) => slice`; its second arg declares the slice's own params
  (`PExtra`, default `{}`), and the generated hook's params are the path-template
  params intersected with `PExtra` (one merged bag — `useTaskById({ projectId,
  id })`). `createFirestate` adapts it to the inline `selector` option by closing
  over the call's params bag, so a slice-hook is just a base hook with the
  selector/`isEqual` baked in (call-site options carry only `enabled`/`readOnly`/
  `queryConstraints`). Derived entries are leaves: no `.select(...).select(...)`.
- `createFirestate` is a *per-resource* hook factory, not an app-global
  registry. Each call builds its own definitions (memoized per base entry within
  that call), so a resource's base hook and all its `.select` slices must go
  through the SAME call to share one subscription — splitting one resource across
  two calls forks it into two listeners with divergent optimistic state. The
  recommended layout is one resource (doc/col) per module with its own
  `createFirestate` call and flat-exported hooks; separate resources are
  separate calls and are correctly independent. Docs and the `react-tasks`
  example follow this layout — keep new examples per-resource.
- Subscriptions are shared and ref-counted, keyed by `(definition, resolved
  path, doc id / semantic query identity)`. Every `useDocument` /
  `useCollection` call for the same resource resolves the *same* underlying
  subscription through `src/core/shared-subscription.ts`, so there is one
  `onSnapshot` listener and one reconciled/optimistic state no matter how many
  hooks (or selectors) read it — a write through any handle is instantly visible
  to all of them. The listener attaches on the first `load()` and tears down
  (the underlying `stop()`) only when the *last* subscriber unmounts; the entry
  is then evicted, so a later mount starts a fresh subscription (a lazy
  collection resets to `isActive: false`). Keying by definition object means two
  distinct definitions that resolve to the same path keep independent
  subscriptions. The lower-level `createDocumentSubscription` /
  `createCollectionSubscription` remain unshared single instances for direct
  (non-React) use.
- `readOnly` is a *per-handle capability*, NOT part of the share key. A writable
  hook (the typical provider — the sole writer) and any number of `readOnly:
  true` hooks (leaves that only read-select) on the same resource resolve the
  same entry and the same shared optimistic state. The shared subscription is
  always built writable; a read-only facade neuters only its own handle's
  writers (`update`/`replaceAt`/`set`/`delete`/`add`/`remove`) and `sync` (its `load` and
  reads pass through), and it does not touch the shared `undoable` flag. A hook
  may pass `readOnly: false` to opt back into writing a read-only-by-default
  definition without forking the shared state.
- Undo recording is a property of the shared subscription, not the individual
  hook: its `onPushUndo` pushes to the store-global undo manager gated by a
  shared `undoable` flag that defaults to `false` and that co-mounted hooks keep
  in sync (last writer wins). Resources opt in with the hook's
  `undoable: true` option.
  Per-call `update(diff, { undoable: false })` still suppresses a single entry.
- Unmounting the last subscriber clears the shared autosave timer and
  unregisters its sync state. Pending debounced edits are not automatically
  flushed on `stop()`.
- Listener snapshots update state (`getState()`/`getHandle()`) at once, but
  the subscriber fan-out is batched per task (`src/core/snapshot-batcher.ts`):
  the first snapshot of a task notifies synchronously, and later snapshots in
  the same task fold into one notify on the next task. The batching window is
  shared by every subscription on a store, so one snapshot each across many
  document subscriptions folds the same way. A burst of server
  writes otherwise drives one synchronous React commit per snapshot and throws
  React #185 (maximum update depth). Local writes still notify synchronously.
- Undo actions are client-local. Grouped undo actions undo newest to oldest and
  redo oldest to newest.
- Firestore updates use flattened diffs for `updateDoc`; full document
  replacement and creation use `setDoc`.
- `update(diff)` merges nested maps; that default does not change.
  `replaceAt(path, value)` (document: field segments; collection: document id,
  then field segments) replaces the subtree at `path` when it builds the next
  `localState` (`replaceAtPath`) and otherwise shares `update`'s pipeline
  (no-op collapse, undo, notify, autosave, rebase). It never writes on its own:
  the sync stays `computeDiff(syncState, localState)`, so replacing an existing
  map writes leaves and each removed key goes out as a `deleteField()` leaf.
  Concurrency follows from that: a remote edit to another field survives,
  including a key added inside the replaced map, and a remote edit to a key the
  replacement removed loses to the local deletion. The exception is an empty
  map at a path that was missing or not a map: it is written whole (`obj = {}`)
  and overwrites a concurrent child this client has not seen. Like `update`, it
  needs current data; on a collection it ignores a document id the collection
  does not hold as an own key (`toString` is not a document; it never creates
  documents). It throws for a malformed path (empty, sparse, or with an empty
  segment) and for `undefined` or a bare `FieldValue` as the whole value. Its
  types (`DocumentFieldPath`, `CollectionFieldPath`, `ValueAtPath`,
  `ReplaceAtValue`) enumerate paths through maps only, up to 10 segments, and
  reject the same root values, also for `unknown`/`any` fields. TypeScript's
  excess-property check is the only thing that rejects another variant's keys,
  so it misses a value passed through a variable or a spread; do not document
  stale-key rejection as a guarantee.
- `deepClone` copies only plain objects and arrays. Every other object
  (Firestore values, `Date`, a modular `DocumentReference`, which has no
  `isEqual` and holds a Firestore instance with cycles) is kept by reference.
- Public declarations must compile against firebase@10.0.0 with
  `skipLibCheck: false`: import no type that 10.0.0 lacks (such as
  `VectorValue`; match it by shape instead), and keep the peer range.
- `computeDiff` diffs a map that replaces a non-map value against `{}` (not the
  old value's own keys), and writes `{}` when that map has no keys; both
  flatten helpers keep an empty object as a value. So an empty map that
  replaces `null` or another type reaches the server. A map over a map is
  diffed key by key as before.
- Pending `localState` is rebased onto **every** incoming snapshot, not only
  the one confirming an inflight write. The prior `syncState` is the baseline:
  `localState = applyDiff(newSnapshot, computeDiff(baseline, localState))`, then
  the baseline advances. Untouched fields follow the server; the client's own
  edits survive; same-field concurrent edits stay last-write-wins (local edit
  preserved and re-sent). Do not gate this rebase on `waitingForUpdate`.
- State is structurally shared and immutable. Mutations copy only the changed
  path (`applyDiff`), snapshots reuse every equal document and nested object of
  the current view (`replaceEqualDeep`), and the rebase does the same against
  the pending `localState`. Never mutate `syncState`, `localState`, or published
  data in place; outside production `notify()` deep-freezes them so a mutation
  throws.
- Firestore opaque values (sentinels, `Timestamp`, `VectorValue`, `Bytes`, …)
  compare only through `opaqueEqual` in `src/utils/diff.ts`, which requires the
  same prototype before it calls `.isEqual`. `VectorValue.isEqual` and
  `Bytes.isEqual` throw when they get a value of another type, so never call
  `.isEqual` across types directly.
- Collections enforce deletes-win: a doc in the baseline but absent from the
  new snapshot was deleted remotely → drop it (and any local edits to it) and
  never recreate it. A doc absent from the baseline but present locally is a
  genuine create (`batch.set`); an existing doc uses `batch.update`.

## Test Guide

Add or update focused tests near the behavior being changed:

- Registry typing/path behavior: `src/registry/schema.test.ts` and
  `src/registry/firestate.test.ts`.
- Document subscription behavior: `src/registry/firestate.test.ts` and
  `src/__tests__/firestate.integration.test.ts`.
- Collection behavior: `src/__tests__/firestate.integration.test.ts` and
  `src/core/store.test.ts`.
- Conflict/rebase and field-path behavior:
  `src/__tests__/conflict-resolution.test.ts`,
  `src/__tests__/reconcile.test.ts`, and `src/__tests__/fieldpath.test.ts`.
- Diff behavior: `src/utils/diff.test.ts`.
- `replaceAt` on document and collection subscriptions (writes, undo,
  coalescing, rebase, input checks, `Date`/`DocumentReference` values, types):
  `src/__tests__/replace-at.test.ts`.
- Published declarations against firebase@10.0.0:
  `compat/firebase-10/consumer.ts`, run by `pnpm check:firebase-10`.
- Structural sharing and dev-mode freezing (identity across edits, snapshots,
  and rebases): `src/__tests__/structural-sharing.test.ts`.
- Snapshot burst batching: `src/__tests__/snapshot-batching.test.ts`.
- Undo behavior: `src/utils/undo.test.ts`.
- Store/global sync behavior: `src/core/store.test.ts`.
- React hook surface — selectors, shared subscriptions, `queryConstraints`
  identity: `src/react/selectors.test.ts`, `src/react/shared-subscription.test.ts`,
  `src/react/hooks.test.ts`.
- Sync-agnostic default handle + per-resource status hooks
  (`use{Name}SyncStatus`/`use{Name}LoadingStatus`): `src/react/status-hooks.test.ts`.

Before finishing code changes, run at least:

```bash
pnpm typecheck
pnpm test
```

For public API or build output changes, also run:

```bash
pnpm build
```

## Documentation

- User README: `README.md`
- Architecture notes: `docs/architecture.md`
- Usage recipes: `docs/api-recipes.md`
- Contributor workflow: `CONTRIBUTING.md`

When changing public behavior, update the README or docs in the same change.
