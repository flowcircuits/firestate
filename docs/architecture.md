# Architecture

Firestate has two public API layers over the same core subscription system.

The recommended layer is the registry API:

- `createFirestate(registry)` creates named React hooks. It is used **once per
  resource** (a document or collection plus its slice-hooks), in that resource's
  own module — not once for the whole app.
- `doc({ path, schema })` declares one document entry.
- `col({ path, schema })` declares one collection entry.

The lower-level layer is:

- `defineDocument(definition)` and `defineCollection(definition)`
- `useDocument({ definition, params })`
- `useCollection({ definition, params })`
- `createDocumentSubscription(...)` and `createCollectionSubscription(...)`

Both layers share the same store, undo manager, diff helpers, autosave logic,
sync tracking, and Firestore listener behavior.

## Data Flow

At runtime, a typical React app follows this flow:

1. The app renders `FirestateProvider` with a Firestore instance.
2. `FirestateProvider` creates a `FirestateStore`.
3. A generated hook from `createFirestate`, or a direct call to `useDocument`
   / `useCollection`, resolves the Firestore path from params.
4. The hook resolves a *shared* document or collection subscription for that
   resource — creating it on first use, reusing it otherwise (see "Shared
   subscriptions" below).
5. The subscription attaches an `onSnapshot` listener when loaded.
6. Snapshots update `syncState`.
7. Mutations update `localState` immediately and schedule autosave.
8. `sync()` computes a diff and writes to Firestore.
9. Later snapshots confirm the write or cause pending local edits to be
   rebased over newer server state.

The public handle always exposes merged data:

```ts
merged = localState ?? syncState
```

For documents, `localState === null` represents a pending delete and surfaces
as `data: undefined`.

State is structurally shared and immutable. A mutation copies only the objects
on the changed path (`applyDiff`). A snapshot runs through `replaceEqualDeep`
against the current view (`localState ?? syncState`), so every document and
nested object whose value did not change keeps its identity, including the
document a confirmed write echoes back. The rebased `localState` is shared the
same way. Outside production, `notify()` deep-freezes `syncState` and
`localState` (`freezeDeepInDevelopment`), so any in-place mutation — internal or
in app code — throws instead of corrupting the diff baseline.

## Shared subscriptions

`src/core/shared-subscription.ts` is a registry that lets many hooks share one
subscription. Without it, each `useDocument` / `useCollection` call would build
its own subscription in a `useMemo` — its own `onSnapshot` listener and its own
optimistic state — so two components reading the same resource would hold two
divergent copies, and a write through one would not be visible to the other.

The registry is scoped per `FirestateStore` (a `WeakMap`) and, within that, per
*definition* object. A resource is keyed by:

- documents: `(resolved collection path, doc id)` — a plain string key;
- collections: `(resolved collection path)` plus *semantic query identity*.
  Distinct queries on one path coexist as separate entries and are matched with
  Firestore's `queryEqual`, so two hooks whose `queryConstraints` arrays differ
  by reference but build the same query share one listener.

Keying by definition (not just the path string) means two distinct definitions
that happen to resolve to the same path keep independent subscriptions — their
schema or autosave config may differ.

`readOnly` is deliberately **not** part of the key. It is a per-handle
capability over the shared state, not a state fork: a writable hook (the typical
provider, and the sole writer) and any number of `readOnly: true` hooks (leaves
that only read-select) resolve the *same* entry, so a write through the writable
handle is instantly visible to every read-only reader. The shared subscription
is always built writable; a read-only facade neuters only its own handle's
writers and `sync` (`load` and reads pass through) and leaves the shared
`undoable` flag untouched. A hook can pass `readOnly: false` to opt back into
writing a read-only-by-default definition off the same shared state.

Lifecycle is ref-counted and lazy:

- The underlying subscription is created the first time any hook resolves the
  resource (in the hook's render-phase `useMemo`), attaching no listener.
- A hook's `subscribe` effect calls `acquire()` (ref count + 1, register its
  change callback) and then `load()` to activate the one shared listener
  (idempotent — only the first activation attaches it).
- The last hook to `release()` runs the underlying `stop()` and evicts the
  entry, so a subsequent mount starts a fresh subscription. A lazy collection
  therefore resets to `isActive: false` after a full unmount, exactly as a
  single hook does.

Because the state is shared, the per-hook `selector` (see below) slices one
reconciled state rather than maintaining a private one, and a write through any
handle is observed by every reader on the resource. Undo recording belongs to
the shared subscription: its `onPushUndo` pushes to the store-global undo
manager, gated by a shared `undoable` flag that co-mounted hooks keep in sync.
The flag defaults to `false`; a resource must explicitly opt into undo
recording with the hook's `undoable: true` option.

The lower-level `createDocumentSubscription` / `createCollectionSubscription`
are unaffected — they return unshared single instances for direct, non-React
use.

## Registry API

`src/registry/firestate.ts` owns the registry API.

Path templates use `{name}` placeholders:

```ts
doc({ path: 'projects/{projectId}', schema: ProjectSchema })
col({ path: 'projects/{projectId}/spaces', schema: SpaceSchema })
```

The template is used twice:

- At the type level, placeholder names become required hook params.
- At runtime, placeholders are interpolated before creating the lower-level
  definition.

Document paths are split at the final slash. For
`projects/{projectId}/revisions/{revisionId}`, the collection path is
`projects/{projectId}/revisions` and the document id template is
`{revisionId}`.

The registry API intentionally requires Zod schemas. Use the lower-level API
when a plain TypeScript definition or custom path derivation is needed.

### Named slice-hooks (`.select`)

`doc()`/`col()` attach a `.select(selector, { isEqual? })` method that returns a
*derived entry* (`__kind: "document-selected"` / `"collection-selected"`) holding
the original entry as `base` plus the selector and comparator. The base is shared
by reference, so the schema/path is declared once. `createFirestate` builds one
underlying definition **per base entry**, memoized by the base object (`entry`
for a base hook, `entry.base` for a selected one), so the base hook and every
slice derived from it pass the *same* definition to `useDocument`/`useCollection`.
That sharing is load-bearing: the shared-subscription registry keys by definition
identity, so one definition means the base hook and all its slice-hooks resolve
ONE shared subscription (one `onSnapshot` listener, one optimistic state).
Building a fresh definition per generated hook would fork a listener apiece. Each
generated hook then just calls `useDocument`/`useCollection` with the selector and
`isEqual` injected — adapting the entry's `(state, params)` selector to the hook's
inline `selector` option by closing over the call's params bag. A slice-hook is
therefore just a base hook with the projection baked in.

The memoization map is local to each `createFirestate` call, which is what makes
the per-resource layout safe: a resource's base hook and its slices, declared in
one call, resolve one definition and so one subscription. The flip side is the
constraint — splitting a single resource's base and slices across two
`createFirestate` calls produces two definitions and forks the subscription. So
the recommended unit is one resource (doc/col) per module with its own
`createFirestate` call; separate resources are independent by construction.

The type layer carries four parameters on a derived entry — `T`, the path literal
`P`, the selector's own params `PExtra` (default `{}`), and the slice `TSelected`.
`HookFor` matches derived entries first (they have no `path`/`schema`, so they
never collide with the base arms) and maps them to a hook whose params are
`ParamsOf<P> & PExtra` (the merged bag) and whose return is the selected handle.
A single `.select` signature with a defaulted `PExtra` keeps the selector's
`state` argument reliably contextually typed for both one- and two-argument
selectors. Derived entries are leaves — they expose no `.select`, so chaining is
a type error.

## Definitions

`src/registry/schema.ts` contains the lower-level definition helpers. They are mostly
identity functions with useful generic overloads.

`defineDocument` accepts:

- `collection`: a string or params function
- `id`: a string or params function
- optional `schema`
- autosave, loading, read-only, and retry options

`defineCollection` accepts:

- `path`: a string or params function
- optional `schema`
- optional lazy loading
- optional Firestore query constraints
- autosave, loading, read-only, and retry options

## Store

`src/core/store.ts` creates the shared `FirestateStore`.

The store owns:

- the Firestore instance
- default autosave and min-load-time config
- the undo manager
- global sync-state tracking
- error reporting

Each subscription registers a unique sync key. On stop, the subscription must
unregister that key so `useIsSynced()` cannot get stuck on stale unsynced
state.

## React Hooks

`src/react/hooks.ts` wraps subscriptions with `useSyncExternalStore`
(`useSyncExternalStoreWithSelector` for `useDocument`/`useCollection`, which
project and diff the observable state — with or without a `selector`).

Important details:

- Hooks return stable disabled handles when `enabled: false`.
- The `useSyncExternalStore` snapshot is the resource's full observable state
  (`DocumentState`/`CollectionState`: `data`, `isLoading`, `isLoaded`,
  `isSynced`, `error`, and a collection's `isActive`), read from the
  subscription's cached `getState()`. An optional `selector` receives that state
  and returns the slice that drives re-renders; the hook routes through
  `useSyncExternalStoreWithSelector` and gates *purely* on that slice via
  `isEqual` (default: the same `valuesEqualForRender` value compare the
  subscription itself uses). A selected handle is re-wrapped to expose only the
  slice as `data` plus the writers and `ref`; the status fields
  (`isLoaded`/`error`/`isActive`) are omitted unless the selector reads them into
  the slice, so churn on an unselected status flag (e.g. `isSynced` on a save)
  cannot re-render it.
- A hook with **no** `selector` projects the **sync-agnostic default**:
  `{ data, isLoaded, error }` for a document, plus `isActive` for a collection —
  never `isSynced`. So the autosave `isSynced` flip cannot re-render a plain data
  reader; the returned default handle (`{ data, isLoaded, error, ...writers, ref }`,
  plus `isActive` for collections) likewise has no `isSynced`/`isLoading`.
  `isLoaded` is `!isLoading` (doc) / `isActive && !isLoading` (col). Save and load
  state are opt-in: the per-resource `use{Name}SyncStatus` /
  `use{Name}LoadingStatus` hooks (generated for base entries by `createFirestate`,
  or the standalone `useDocumentSyncStatus`/… helpers) are thin readers over
  `useDocument`/`useCollection` with a fixed read-only selector, so they resolve
  the same shared entry — one listener — and read the same optimistic state.
- Either way the projection deliberately excludes methods and `ref`. Otherwise a
  subscription rebuild whose projection happened to be value-equal would be
  collapsed by `isEqual`, and the hook would keep handing back the previous
  subscription's methods (e.g. `load()` against torn-down constraints). `ref` is
  read from `getHandle()` when the handle is built. Methods are wrappers built
  once per `shared` facade that call `getHandle()[method]` when invoked, so they
  always reach the facade's *current* subscription. This matters because the
  facade can switch subscriptions after render without the projection changing:
  hooks that render together each build a provisional entry, and `acquire()`
  makes every hook after the first adopt the first one's entry. Likewise, a
  re-acquire after refCount hit 0 rebuilds the entry's stopped subscription.
  Methods copied at render time would keep calling the abandoned subscription,
  which has no snapshot and drops the write.
- Disabled hooks do not resolve params or create subscriptions.
- Toggling `undoable` should not rebuild Firestore listeners.
- `queryConstraints` are keyed by semantic query identity, not array
  reference. `QueryConstraint` objects are opaque, so Firestate never
  hand-rolls a deep compare; instead `useCollection` builds the query and
  compares it with Firestore's own `queryEqual`. When upstream state churns
  array references without changing the query (e.g. ids derived from
  document data on each render), the listener is preserved; a genuine query change
  rebuilds it. Callers need not memoize the array for correctness.
- Subscription state and handles are both cached until state changes (`getState()`
  and `getHandle()` return identity-stable references, rebuilt only on `notify()`),
  so React sees stable snapshots between commits.
- Listener snapshots publish state at once but batch the subscriber fan-out per
  task: the first snapshot of a task notifies, and later snapshots in the same
  task fold into one notify on the next task. The window is shared per store,
  across subscriptions. This keeps a burst of server
  writes from driving 50+ synchronous React commits (React #185).

## Document Subscriptions

`src/core/document.ts` owns single-document behavior.

State has three local edit cases:

- `undefined`: no pending local edits
- `null`: pending delete
- object: pending set or update

`update(diff)`:

- requires current data
- applies the diff locally
- pushes an undo action unless disabled
- schedules autosave
- syncs later with `updateDoc(flattenDiff(diff))`

`set(data)`:

- validates with Zod when a schema is present
- stores the caller's original object, not the parsed value
- creates or replaces the document with `setDoc`

`delete()`:

- marks a pending delete locally
- syncs later with `deleteDoc`

On **every** incoming snapshot — not only the one that confirms an inflight
write — Firestate rebases pending local edits onto the new server state. The
snapshot that was previously in `syncState` acts as the *baseline*: the user's
own edits are re-derived as `computeDiff(baseline, localState)` and re-applied
over the new snapshot, then the baseline advances. Fields the user did not touch
follow the server (so a collaborator's change to another field is adopted), and
the user's actual edits are preserved. If the rebase leaves nothing differing
from the server, `localState` is dropped and the subscription is back in sync.

For both documents and collections, the first snapshot after a write is
submitted also reapplies edits measured against what that write shows.
This preserves a newer local edit made before the listener echo, even when it
returns a field to its previous snapshot value (`A → write B → edit A`). The
echo of B must leave A visible and dirty so the next sync writes A. Unedited
fields still follow the incoming snapshot.

Firestore raises a snapshot for each change of the listener's view, in order, but
delivers it later. More writes, and the results of earlier ones, can come first.
Each subscription therefore keeps the writes whose snapshot is still to come
(`unreportedWrites` in `src/core/outstanding-write.ts`), each with the view it
should produce.

Elapsed time does not tell which snapshot belongs to which write, because the SDK
can process an event long after the app submitted a write. Firestate uses a
**fence** instead (`fence` in `src/core/outstanding-write.ts`): a one-time
`onSnapshotsInSync` listener. The SDK runs writes, server events, and rejections
one at a time from a single queue. Adding that listener is an operation of the
same queue, and its first event is delivered in order with the snapshots. So a
fence runs after every snapshot raised before it and before every snapshot
raised later. `src/__tests__/firestore-ordering.test.ts` checks this order with
the real SDK. No timer may decide whether an edit is dropped, who deleted a
document, or whether a rollback has passed.

- `sync()` measures edits against the view the listener will end on, not only
  against `syncState`. After `write B → edit A`, the edit equals `syncState` but
  is still sent. A transform such as `increment` that a write in flight already
  carries is not sent again.
- `sync()` sets a fence before and after each write. A snapshot between the two
  was raised by that write. Every other snapshot is another client's change or a
  rollback. If it shows an older write but not the newest one (`write B → write C
  → undo to B`, then the snapshot of B), or another client's change from before
  them, the local edit stays dirty and the remaining writes are predicted on top
  of that snapshot.
- A document missing from the snapshot of our own delete is not a remote delete. A
  local copy is then an undo of that delete: it stays, takes over later changes of
  other clients, and the next sync creates the document again. Any other missing
  document was deleted remotely, and that delete wins, also over the undo of our
  own later delete of it.
- Until our delete is shown, or its rollback has passed, Firestate does not know
  who deleted the document. `sync()` then waits before it creates the document
  again for an undo. An explicit `set()` or `add()` does not wait and always
  creates the document. After `stop()` the subscription keeps
  its listener until this is known for every delete in flight
  (`detachWhenSettled`), and removes it then. So a waiting save still runs, with
  the edits up to `stop()`, and another client's earlier delete still wins.
- While an undo has the document back already, later edits use `updateDoc`, so they
  cannot create it again after another client's delete.
- A write that changes nothing the listener can see raises no snapshot. Its second
  fence then removes it from the list.

A delete of another client that reaches this client only after our own delete took
effect raises no snapshot: the document is already missing. The client cannot see
it, so an undo restores the document, as it does after any own delete.

Same-field concurrent edits stay last-write-wins: the local edit is preserved
and re-sent on the next sync. Rebasing continuously (rather than only inside the
inflight window) is what prevents a concurrent snapshot from leaving a pending
edit on a stale base — the cause of the optimistic-revert / collaborator-clobber
class of bugs.

### Rejected writes

Firestore shows a write to the listener before the server accepts it (the
echo), and that snapshot absorbs the edit into `syncState`. If the server then
rejects the write, Firestore rejects the promise first and sends a rollback
snapshot second. Measured against the echo, the rollback looks like a server
change and would drop the edit.

So each subscription records its outstanding writes
(`src/core/outstanding-write.ts`). When one is rejected, Firestate takes that
write back out of `syncState`, keeps the current view as `localState`, and puts
back any later write the listener already reported. The rollback snapshot then
rebases like any other, and `sync()` sends the edit again. This covers updates,
creations, and deletes, for documents and collections.

- `error` stays set and `isSynced` stays `false` until the edit is saved or
  nothing is left to save. Snapshots clear only listener errors. The echo of a
  retry does not count as saved; the server must accept the retry.
- A snapshot does not schedule an autosave while a write error is set, so a
  denied write cannot loop. An explicit `sync()` or a newer edit retries it.
- Firestore sends no rollback snapshot when the server already holds the
  rejected value, and a retry then produces no echo. Until a snapshot arrives,
  Firestate keeps the last view (`viewBeforeRejection`). A difference from that
  view counts as an edit too, and a successful retry settles against it.
- A snapshot raised before the rollback can arrive after the rejection and still
  show the rejected value, also when it reports another client's change. Until
  the rollback has passed (`pendingRollbacks`), Firestate takes the value out of
  each snapshot, so none of them counts as a save or clears the error.
- Firestore raises the rollback in the same operation that rejects the promise. A
  fence set in the rejection handler therefore runs after it. If a rejected delete
  got no rollback by then, another client had deleted the document first, and that
  delete wins.
- A later write that the server accepted can repeat the rejected edit. Firestate
  then keeps the edit, even while a snapshot from before is still to come.
- Deletes still win. An update whose document left the listener's view before
  the rejection is not restored. This includes a collection edit that moved its
  own document out of the query.

## Collection Subscriptions

`src/core/collection.ts` owns collection behavior.

Collections store data as `Record<string, T>`, keyed by Firestore document id.
Snapshot data is normalized so each document includes its `id`.

Collection mutations require the first snapshot. Before that, `add`, `update`,
and `remove` bail rather than guessing what server fields exist.

`add(data)` can auto-generate an id synchronously. It returns `undefined` if
the mutation is dropped.

The continuous rebase (see Document Subscriptions) runs per document. It also
enforces **deletes win**: a document present in the baseline but absent from the
new snapshot was deleted remotely, so it is dropped from `localState` along with
any pending edits to it and is never recreated — even if this client was editing
it when the delete landed.

Collection sync uses a Firestore write batch:

- new docs (absent from the server) use `batch.set`
- existing docs use `batch.update` with flattened diffs — `updateDoc` fails if
  the doc was deleted in a race, so a remotely-deleted doc is not resurrected
- removed docs use `batch.delete`

## Diff Utilities

`src/utils/diff.ts` is Firestore-aware:

- removed fields become `deleteField()`
- arrays are replaced as whole values
- nested plain objects are recursively diffed
- `Timestamp` and `Date` values are compared and cloned specially. Firestore
  stores a `Date` as a `Timestamp`, so a `Date` and a `Timestamp` of exactly the
  same instant are equal: the edit counts as saved and is not written again.
  State then holds the stored `Timestamp`
- `applyDiff` and `applyOverridesAtPaths` copy only the changed path
- `replaceEqualDeep` reuses every equal subtree of the previous value
- Firestore sentinels are preserved while flattening

These helpers are shared by document sync, collection sync, and undo.

## Undo

`src/utils/undo.ts` is framework agnostic.

Subscriptions push undo actions eagerly when local mutations are made. Grouped
actions with the same `groupId` are merged. Undo applies grouped actions from
newest to oldest; redo applies them from oldest to newest.

Field-edit undo/redo skips documents that are no longer in the subscription's
current data after a remote deletion (or removal from a collection query).
Surviving documents in the same entry or group still replay. Remote deletion
also drops pending document field edits, so they cannot become creates on the
next sync. Explicit creation and undo of a local delete still restore documents;
field edits to a local-only creation remain undoable before its first sync.

Undo state is local to the current store/client. It does not sync through
Firestore.
