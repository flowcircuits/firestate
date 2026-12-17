import {
    collection,
    doc,
    onSnapshot,
    query,
    writeBatch,
    deleteField,
    type FieldPath,
    WithFieldValue,
    QueryConstraint,
    type CollectionReference,
    type Query,
} from 'firebase/firestore'
import type {
    CollectionDefinition,
    CollectionHandle,
    CollectionState,
    DeepPartial,
    FirestoreObject,
    Subscriber,
    Unsubscribe,
    UpdateOptions,
} from '../types'
import type { FirestateStore } from './store'
import {
    acceptSnapshot,
    collectionOperations,
    findPendingDelete,
    findPendingRollback,
    getExpectedView,
    getPendingDeletes,
    getRolledBackView,
    getWriteBase,
    isOwnDelete,
    isViewPending,
    isWritePending,
    noteRejection,
    settleOutstandingWrite,
    submitWrite,
    takeShownWrite,
    trackWrite,
    type OutstandingWrite,
    type Rejection,
} from './outstanding-write'
import { getSnapshotBatcher } from './snapshot-batcher'
import {
    applyDiff,
    applyOverridesAtPaths,
    computeDiff,
    deepClone,
    diffToFieldPathArgs,
    dropCommittedSentinels,
    freezeDeepInDevelopment,
    isDeepEqual,
    isDiffEmpty,
    mergeDiffs,
    observableStateChanged,
    reconcileDisplayOverrides,
    replaceEqualDeep,
    revertChange,
    valuesEqualForNoOp,
} from '../utils/diff'

// Module-level counter so each subscription instance gets a unique sync key,
// even when multiple instances target the same collection path.
let syncKeyCounter = 0

/**
 * Ensure every document carries its own id. Copies only a document whose id
 * is missing or wrong (and the record holding it), so state stays shared.
 */
const withDocIds = <TData extends FirestoreObject>(
    data: Record<string, TData>
): Record<string, TData> => {
    let result = data
    for (const [docId, docData] of Object.entries(data)) {
        if (
            docData &&
            typeof docData === 'object' &&
            (docData as Record<string, unknown>).id !== docId
        ) {
            if (result === data) result = { ...data }
            result[docId] = { ...docData, id: docId }
        }
    }
    return result
}

/** Copy `data` without the documents in `docIds`, if there are any. */
const withoutDocs = <T extends Record<string, unknown> | undefined>(
    data: T,
    docIds: string[]
): T => {
    if (data === undefined || docIds.length === 0) return data
    const result = { ...data }
    for (const docId of docIds) delete result[docId]
    return result
}

/**
 * Build the Firestore query a collection subscription runs: `definition`-level
 * constraints first, then hook-level `extraConstraints`. With no constraints at
 * all the bare collection reference is itself a valid `Query`.
 *
 * Single source of truth for query assembly. `useCollection` decides whether a
 * fresh `queryConstraints` array is semantically the same query — and so
 * whether to keep the existing listener instead of tearing it down — by
 * building the prospective query with this exact function and comparing via
 * Firestore's `queryEqual` (see hooks.ts). That comparison is only correct if
 * it assembles the query the same way the subscription does, so both paths MUST
 * go through here. Don't re-inline the merge order at either call site.
 */
export const buildCollectionQuery = <TData>(
    ref: CollectionReference<TData>,
    definitionConstraints: QueryConstraint[] | undefined,
    extraConstraints: QueryConstraint[] | undefined
): Query<TData> => {
    const all = [...(definitionConstraints ?? []), ...(extraConstraints ?? [])]
    return all.length > 0 ? query(ref, ...all) : ref
}

/**
 * Options for creating a collection subscription
 */
export interface CollectionOptions<TData extends FirestoreObject> {
    /** The store instance */
    store: FirestateStore
    /** Collection definition from defineCollection() */
    definition: CollectionDefinition<TData>
    /**
     * Resolved collection path. If omitted and `definition.path` is a string,
     * that value is used. If `definition.path` is a function, this option is
     * required.
     */
    collectionPath?: string
    /** Override read-only setting */
    readOnly?: boolean
    /** Additional query constraints */
    queryConstraints?: QueryConstraint[]
    /** Callback for pushing undo actions */
    onPushUndo?: (
        undoAction: () => void,
        redoAction: () => void,
        options?: UpdateOptions
    ) => void
}

/**
 * Internal state for a collection subscription
 */
interface CollectionInternalState<T extends FirestoreObject> {
    syncState: Record<string, T> | undefined
    localState: Record<string, T> | undefined
    isLoading: boolean
    isActive: boolean
    error: Error | undefined
    /**
     * The payload of the last batch the server durably accepted (set the
     * moment `batch.commit()` resolves, consumed by the next snapshot's
     * rebase). Lets the rebase recognize a committed FieldValue sentinel and
     * drop it instead of re-deriving and re-writing it forever — see
     * `dropCommittedSentinels`.
     */
    committedWrite: Record<string, T> | undefined
    /** Batches whose commit has not settled, oldest first. */
    outstandingWrites: OutstandingWrite<Record<string, T>>[]
    /** Batches no snapshot has shown yet, oldest first. See document.ts. */
    unreportedWrites: OutstandingWrite<Record<string, T>>[]
    /** See document.ts. */
    pendingRollbacks: Rejection<Record<string, T>>[]
    /** Error of a rejected batch whose edits are not saved yet. See document.ts. */
    writeError: Error | undefined
    /** See document.ts for the full contract. */
    viewBeforeRejection: Record<string, T> | undefined
    /**
     * Frozen display values for `serverTimestamp()` sentinels currently
     * sitting in `localState`. Keyed by JSON-encoded path segments (including
     * the literal doc ID). See document.ts for the full contract.
     */
    displayOverrides: Map<string, unknown>
}

/**
 * Create a collection subscription.
 * This is a low-level API - prefer using useCollection hook in React.
 *
 * @example
 * ```ts
 * const subscription = createCollectionSubscription({
 *   store,
 *   definition: spacesCollection,
 *   collectionPath: 'projects/123/spaces',
 * })
 *
 * const unsubscribe = subscription.subscribe((state) => {
 *   console.log('Collection state:', state)
 * })
 *
 * subscription.load() // For lazy collections
 * ```
 */
export const createCollectionSubscription = <TData extends FirestoreObject>(
    options: CollectionOptions<TData>
): {
    /** Activate the subscription (for lazy loading) */
    load: () => void
    /** Stop the Firestore listener */
    stop: () => void
    /** Subscribe to state changes */
    subscribe: (fn: Subscriber<CollectionState<TData>>) => Unsubscribe
    /** Get current state */
    getState: () => CollectionState<TData>
    /** Get collection handle for updates */
    getHandle: () => CollectionHandle<TData>
    /** Force sync now */
    sync: () => Promise<void>
} => {
    const { store, definition, collectionPath: resolvedPath, readOnly, queryConstraints: extraConstraints, onPushUndo } = options
    const { firestore, autosave: defaultAutosave, minLoadTime: defaultMinLoadTime } = store

    const {
        path,
        autosave = defaultAutosave,
        minLoadTime = defaultMinLoadTime,
        readOnly: definitionReadOnly,
        lazy = false,
        queryConstraints: definitionConstraints,
        retryOnError = false,
        retryInterval = 5000,
        schema,
    } = definition

    const isReadOnly = readOnly ?? definitionReadOnly ?? false
    // Prefer the caller-resolved path. Fall back to a string `definition.path`
    // for ergonomic direct use; if both are missing, the caller forgot to
    // resolve a function path.
    const collectionPath = resolvedPath ?? (typeof path === 'string' ? path : undefined)
    if (collectionPath === undefined) {
        throw new Error(
            `createCollectionSubscription: definition.path is a function; pass a resolved collectionPath in options.`
        )
    }
    // Create collection reference
    const collectionRef = collection(firestore, collectionPath) as CollectionReference<TData>

    // Internal state
    const state: CollectionInternalState<TData> = {
        syncState: undefined,
        localState: undefined,
        isLoading: !lazy,
        isActive: !lazy,
        error: undefined,
        committedWrite: undefined,
        outstandingWrites: [],
        unreportedWrites: [],
        pendingRollbacks: [],
        writeError: undefined,
        viewBeforeRejection: undefined,
        displayOverrides: new Map(),
    }

    const operations = collectionOperations<TData>()
    const subscribers = new Set<Subscriber<CollectionState<TData>>>()
    let unsubscribeListener: Unsubscribe | null = null
    // See document.ts.
    let isStopped = false
    let isListenerEnded = false
    let hasMissedSnapshot = false
    // Documents that add() created again after a local delete. Unlike an undo of
    // that delete, they do not give way to another client's delete.
    const recreatedIds = new Set<string>()
    let autosaveTimeout: ReturnType<typeof setTimeout> | null = null
    // Whether an edit was made after the last sync() submitted localState.
    let hasUnsubmittedEdit = false
    let minLoadTimeout: ReturnType<typeof setTimeout> | null = null
    let retryTimeout: ReturnType<typeof setTimeout> | null = null
    let minLoadTimeElapsed = false
    let loaded = false
    // Cached handle — returns the same reference until notify() invalidates
    // it. Lets useSyncExternalStore consumers rely on handle identity.
    let cachedHandle: CollectionHandle<TData> | null = null

    // Unique key for sync tracking, scoped per-instance so multiple
    // subscriptions to the same path don't share (or clobber) one entry.
    const syncKey = `col:${collectionPath}#${++syncKeyCounter}`

    const getMergedData = (): Record<string, TData> => {
        const base = state.localState ?? state.syncState ?? {}
        return applyOverridesAtPaths(base, state.displayOverrides)
    }

    const getPublicState = (): CollectionState<TData> => ({
        data: getMergedData(),
        isLoading: state.isLoading,
        // Active AND past the initial load: a lazy collection is not "loaded"
        // until load() activates it and the first snapshot settles. This is the
        // app-level "ready to render the list" signal.
        isLoaded: state.isActive && !state.isLoading,
        isSynced:
            state.localState === undefined && state.writeError === undefined,
        isActive: state.isActive,
        error: state.error,
    })

    // Last public state actually published — see document.ts for the full
    // contract behind this snapshot-side no-op collapse (§3/§4).
    let lastPublished: CollectionState<TData> | null = null
    // Cached public state — see document.ts; lets the hook layer use getState()
    // as a stable useSyncExternalStore snapshot.
    let cachedState: CollectionState<TData> | null = null

    const publicStateChanged = (
        prev: CollectionState<TData>,
        next: CollectionState<TData>
    ): boolean =>
        // isActive is collection-specific (lazy loading); the rest of the
        // observable no-op collapse is shared with documents.
        prev.isActive !== next.isActive ||
        observableStateChanged(prev, next)

    // Makes the current state visible to getState()/getHandle(). Returns
    // whether anything observable changed.
    const publishState = (): boolean => {
        // State is structurally shared between syncState, localState, and
        // every published snapshot, so it must never be mutated in place.
        freezeDeepInDevelopment(state.syncState)
        freezeDeepInDevelopment(state.localState)
        // Reconcile display overrides against the current localState
        // before publishing — see document.ts for the full contract.
        reconcileDisplayOverrides(
            state.localState as Record<string, unknown> | undefined,
            state.displayOverrides
        )
        const publicState = getPublicState()
        // Snapshot-side no-op collapse: nothing observable changed → publish
        // nothing, keeping the cached handle identity stable.
        if (lastPublished !== null && !publicStateChanged(lastPublished, publicState)) {
            return false
        }
        lastPublished = publicState
        cachedHandle = null
        // Reuse the published state as the cached snapshot (see document.ts).
        cachedState = publicState
        if (!isStopped) store.reportSyncState(syncKey, publicState.isSynced)
        return true
    }

    const notifySubscribers = () => {
        hasMissedSnapshot = false
        const publicState = getState()
        subscribers.forEach((fn) => fn(publicState))
    }

    const notify = () => {
        if (!publishState()) return
        snapshotBatcher.discardDeferred(notifySubscribers)
        notifySubscribers()
    }

    // Snapshots update state at once but batch the subscriber fan-out across
    // the store, so a burst of snapshots in one task re-renders consumers at
    // most twice.
    const snapshotBatcher = getSnapshotBatcher(store)

    const notifySnapshot = () => {
        if (!publishState()) return
        if (isStopped) hasMissedSnapshot = true
        else snapshotBatcher.publishSnapshot(notifySubscribers)
    }

    // Pre-snapshot mutations are unsafe because computing a partial-update
    // local state without knowing the existing server fields would cause the
    // subsequent diff to mark unrelated fields as deleted. Document mutations
    // bail the same way when there's no current data.
    const warnNoSnapshot = (method: string) => {
        if (process.env.NODE_ENV !== 'production') {
            console.warn(
                `[firestate] ${method}() on ${collectionPath} was ignored: the first snapshot has not arrived yet. ` +
                    `Gate calls on the collection's isLoading/isActive state, or await the first data before mutating.`
            )
        }
    }

    const updateState = (
        diff: WithFieldValue<DeepPartial<Record<string, TData>>>,
        undoOptions: UpdateOptions = {}
    ) => {
        if (isReadOnly) return
        if (state.syncState === undefined) {
            warnNoSnapshot('update')
            return
        }

        // Use raw localState as the mutation base so serverTimestamp() sentinels
        // in localState survive into newLocalState. getMergedData() substitutes
        // display-override Timestamps at sentinel paths, which would erase the
        // sentinel from state.localState on the next update() call.
        // applyDiff copies only the changed documents, so every untouched
        // document keeps its identity for downstream memoization.
        const rawBase = state.localState ?? state.syncState ?? {}
        const newLocalState = withDocIds(
            applyDiff(
                rawBase as FirestoreObject,
                diff as WithFieldValue<DeepPartial<FirestoreObject>>
            ) as Record<string, TData>
        )

        // No-op collapse (§3): a write whose merged result equals the current
        // view produces NO new state identity, undo entry, notify, or
        // autosave. rawBase and newLocalState are compared after id injection
        // so both carry ids; valuesEqualForNoOp closes the NaN /
        // explicit-undefined gaps that defeat a naive guard.
        if (valuesEqualForNoOp(rawBase, newLocalState)) return

        // Push undo eagerly against the pre-mutation snapshot. Cmd+Z within
        // the autosave window pops this entry, applies the inverse via
        // updateState, and the sync() no-op shortcut absorbs the resulting
        // same-as-syncState case without a Firestore write.
        if (undoOptions?.undoable !== false && onPushUndo) {
            const undoDiff = computeDiff(
                newLocalState as FirestoreObject,
                rawBase as FirestoreObject
            )
            const redoDiff = computeDiff(
                rawBase as FirestoreObject,
                newLocalState as FirestoreObject
            )
            // Only field edits require an existing target at replay time.
            // Explicit creates/deletes must still support redo/restore, and a
            // local-only document is a valid target even before its first sync.
            const editedDocIds = new Set(
                Object.keys(redoDiff).filter(
                    (id) => id in rawBase && id in newLocalState
                )
            )
            const replay = (replayDiff: FirestoreObject) => {
                const current = state.localState ?? state.syncState ?? {}
                const applicable = Object.fromEntries(
                    Object.entries(replayDiff).filter(
                        ([id]) => !editedDocIds.has(id) || id in current
                    )
                )
                updateState(
                    applicable as WithFieldValue<DeepPartial<Record<string, TData>>>,
                    { undoable: false }
                )
            }
            onPushUndo(
                () => replay(undoDiff),
                () => replay(redoDiff),
                undoOptions
            )
        }

        state.localState = newLocalState
        hasUnsubmittedEdit = true

        notify()
        scheduleAutosave()
    }

    // Overloaded: callers can pass (id, data, opts) or (data, opts). The
    // no-id form generates a Firestore auto-id via doc(collectionRef).id and
    // returns it so the caller can reference the new doc immediately.
    // Returns undefined when the mutation is dropped so callers can't
    // accidentally route on or persist an id that was never queued.
    function addDocument(
        id: string,
        data: Omit<TData, 'id'>,
        undoOptions?: UpdateOptions
    ): string | undefined
    function addDocument(
        data: Omit<TData, 'id'>,
        undoOptions?: UpdateOptions
    ): string | undefined
    function addDocument(
        idOrData: string | Omit<TData, 'id'>,
        dataOrOptions?: Omit<TData, 'id'> | UpdateOptions,
        maybeUndoOptions?: UpdateOptions
    ): string | undefined {
        const hasExplicitId = typeof idOrData === 'string'
        const data = (hasExplicitId ? dataOrOptions : idOrData) as Omit<TData, 'id'>
        const undoOptions = (hasExplicitId
            ? maybeUndoOptions
            : (dataOrOptions as UpdateOptions | undefined)) ?? {}

        if (isReadOnly) return undefined
        if (state.syncState === undefined) {
            // Bail rather than queueing: an explicit id that happens to exist
            // on the server would round-trip through computeDiff and clobber
            // any remote-only fields, and we have no way to know without a
            // first snapshot.
            warnNoSnapshot('add')
            return undefined
        }

        // Only allocate an auto-id once we know we're going to queue the
        // write — otherwise the caller might persist an id that was dropped.
        const id = hasExplicitId ? (idOrData as string) : doc(collectionRef).id

        // Use schema.parse as a validation guard — throw on bad input — but
        // discard the parsed result and store the caller's original object
        // with id attached. Storing parsed output would silently drop
        // unknown keys via Zod's default `.strip()` and re-transform on
        // undo/redo replay. We feed `{ ...data, id }` to parse so the same
        // validation works whether the user's schema declares `id` or not.
        // Copy the caller's data (like set() does): state is frozen outside
        // production, and the caller's object must stay theirs to edit.
        const newDoc = { ...deepClone(data), id } as unknown as TData
        if (schema) schema.parse(newDoc)

        const currentData = getMergedData()
        const newLocalState = { ...currentData, [id]: newDoc }

        // No-op collapse (§3): adding an id that already holds identical data
        // is a complete no-op. The returned id stays meaningful (the doc
        // exists with that data) but no write/undo/notify is produced.
        if (valuesEqualForNoOp(currentData, newLocalState)) return id

        // Push undo eagerly. Inverse diff deletes the just-added doc.
        if (undoOptions?.undoable !== false && onPushUndo) {
            const undoDiff = computeDiff(
                newLocalState as FirestoreObject,
                currentData as FirestoreObject
            )
            const redoDiff = computeDiff(
                currentData as FirestoreObject,
                newLocalState as FirestoreObject
            )
            onPushUndo(
                () => updateState(undoDiff as WithFieldValue<DeepPartial<Record<string, TData>>>, { undoable: false }),
                () => updateState(redoDiff as WithFieldValue<DeepPartial<Record<string, TData>>>, { undoable: false }),
                undoOptions
            )
        }

        if (!(id in currentData)) recreatedIds.add(id)

        // An add over a document whose delete was rejected, and that the
        // listener does not show, is a creation and not an undo of the delete.
        const view = state.viewBeforeRejection
        if (view !== undefined && !(id in view) && id in state.syncState) {
            state.syncState = { ...state.syncState }
            delete state.syncState[id]
        }

        state.localState = newLocalState
        hasUnsubmittedEdit = true

        notify()
        scheduleAutosave()

        return id
    }

    const removeDocument = (id: string, undoOptions: UpdateOptions = {}) => {
        if (isReadOnly) return
        if (state.syncState === undefined) {
            warnNoSnapshot('remove')
            return
        }

        const currentData = getMergedData()
        if (!(id in currentData)) return

        const newLocalState = { ...currentData }
        delete newLocalState[id]
        recreatedIds.delete(id)

        // Push undo eagerly. Inverse diff re-adds the removed doc.
        if (undoOptions?.undoable !== false && onPushUndo) {
            const undoDiff = computeDiff(
                newLocalState as FirestoreObject,
                currentData as FirestoreObject
            )
            const redoDiff = computeDiff(
                currentData as FirestoreObject,
                newLocalState as FirestoreObject
            )
            onPushUndo(
                () => updateState(undoDiff as WithFieldValue<DeepPartial<Record<string, TData>>>, { undoable: false }),
                () => updateState(redoDiff as WithFieldValue<DeepPartial<Record<string, TData>>>, { undoable: false }),
                undoOptions
            )
        }

        state.localState = newLocalState
        hasUnsubmittedEdit = true

        notify()
        scheduleAutosave()
    }

    const cancelAutosave = () => {
        if (autosaveTimeout) {
            clearTimeout(autosaveTimeout)
            autosaveTimeout = null
        }
    }

    const scheduleAutosave = () => {
        cancelAutosave()
        if (autosave > 0) {
            autosaveTimeout = setTimeout(() => {
                sync()
            }, autosave)
        }
    }

    // See document.ts.
    const scheduleAutosaveOfEdits = () => {
        if (
            !isStopped &&
            state.localState !== undefined &&
            state.writeError === undefined
        ) {
            scheduleAutosave()
        }
    }

    const clearWriteError = () => {
        if (state.error === state.writeError) state.error = undefined
        state.writeError = undefined
    }

    const isRetrying = () =>
        state.outstandingWrites.some((write) => write.retriedError)

    // See document.ts.
    const settleWriteError = () => {
        if (state.localState === undefined && !isRetrying()) clearWriteError()
    }

    // See document.ts. A document in `baseline` but not in the last view is one
    // whose delete was rejected. The listener reports query membership, not
    // existence, so bringing it back locally is not an edit: writing it whole
    // could recreate a deleted document or overwrite a live one.
    const getLocalEdits = (
        baseline: Record<string, TData>,
        local: Record<string, TData>
    ) => {
        const edits = computeDiff<FirestoreObject>(baseline, local)
        const view = state.viewBeforeRejection
        if (view === undefined) return edits
        const visible = Object.fromEntries(
            Object.entries(local).filter(
                ([id]) => id in view || !(id in baseline)
            )
        )
        return mergeDiffs<FirestoreObject>(edits, computeDiff(view, visible))
    }

    const handleWriteSuccess = (
        accepted: OutstandingWrite<Record<string, TData>>
    ) => {
        const { payload, retriedError } = accepted
        accepted.isAccepted = true
        // See document.ts.
        const view = state.viewBeforeRejection
        if (view && state.pendingRollbacks.length > 0) {
            state.syncState = {
                ...state.syncState,
                ...getRolledBackView(state, view, operations),
            }
        }
        // The server durably accepted this batch — record it for the
        // next snapshot's rebase to drop committed sentinels.
        if (payload !== null) state.committedWrite = payload

        if (retriedError === undefined || !unsubscribeListener) return

        // The retry carried every pending edit, so an error from before it is
        // resolved. A batch rejected during the retry keeps its own error
        // while its edits are unsaved.
        if (state.writeError === retriedError) clearWriteError()
        else settleWriteError()
        confirmView(accepted)
    }

    // See document.ts.
    const confirmView = async (
        accepted: OutstandingWrite<Record<string, TData>>
    ): Promise<void> => {
        const view = state.viewBeforeRejection
        const pendingRollback =
            view && findPendingRollback(state, view, operations)
        if (pendingRollback) {
            notify()
            await pendingRollback.whenRolledBack
            if (!unsubscribeListener || state.viewBeforeRejection !== view) return
            return confirmView(accepted)
        }
        if (view === undefined || isWritePending(state, accepted)) notify()
        else handleSnapshot(view, accepted, true)
    }

    // See document.ts.
    const takeBack = (
        view: Record<string, TData>,
        rolledBack: Record<string, TData> = {}
    ) => {
        if (isDeepEqual(rolledBack, view)) return
        state.viewBeforeRejection ??= view
        state.syncState = rolledBack
        state.localState ??= view
    }

    // See document.ts.
    const handleRolledBack = () => {
        const view = state.viewBeforeRejection
        if (!unsubscribeListener || state.pendingRollbacks.length > 0 || !view)
            return settleUnchangedEdits()
        const gone = Object.keys(state.syncState ?? {}).filter(
            (docId) => !(docId in view)
        )
        if (gone.length === 0) return settleUnchangedEdits()
        state.syncState = withoutDocs(state.syncState, gone)
        state.localState = withoutDocs(
            state.localState,
            gone.filter((docId) => !recreatedIds.has(docId))
        )
        if (isEditUnchanged()) dropEdit()
        else notify()
    }

    // See document.ts.
    const takeBackRejected = (
        confirmed: Record<string, TData> | undefined,
        rejection: Rejection<Record<string, TData>> | undefined
    ) => {
        if (!rejection || state.syncState === undefined) return
        takeBack(state.syncState, confirmed)
        if (!state.viewBeforeRejection) return
        state.writeError = rejection.error
        state.error = rejection.error
    }

    // See document.ts.
    const isEditUnchanged = (): boolean =>
        !isViewPending(state) &&
        state.syncState !== undefined &&
        state.localState !== undefined &&
        isDeepEqual(state.localState, state.syncState) &&
        (state.viewBeforeRejection === undefined ||
            isDiffEmpty(getLocalEdits(state.syncState, state.localState)))

    const dropEdit = () => {
        if (state.viewBeforeRejection !== undefined) {
            handleSnapshot(state.viewBeforeRejection, undefined, true)
            return
        }
        state.localState = undefined
        settleWriteError()
        notify()
    }

    // See document.ts.
    const settleUnchangedEdits = () => {
        if (
            !unsubscribeListener ||
            state.pendingRollbacks.length > 0 ||
            !isEditUnchanged()
        )
            return
        if (!isRetrying()) state.writeError = undefined
        dropEdit()
    }

    const handleWriteRejection = (
        error: Error,
        rejected: OutstandingWrite<Record<string, TData>>,
        later: OutstandingWrite<Record<string, TData>>[]
    ) => {
        noteRejection(
            firestore,
            state,
            { rejected, later, error },
            operations,
            handleRolledBack
        )

        // See document.ts.
        if (state.syncState !== undefined && unsubscribeListener) {
            const { syncState } = state
            const rolledBack = operations.rollBack(
                syncState,
                rejected,
                later.filter((write) => write.reported)
            )
            const deletedIds = Object.keys(rolledBack ?? {}).filter(
                (docId) =>
                    !(docId in syncState) && !(docId in (rejected.payload ?? {}))
            )
            takeBack(
                syncState,
                rejected.reported
                    ? rolledBack
                    : {
                          ...syncState,
                          ...Object.fromEntries(
                              deletedIds.map((id) => [id, rolledBack![id]!])
                          ),
                      }
            )
        }

        // Surface to React: handle.error reflects the failure and the
        // listener will keep state.localState so consumers can retry by
        // calling sync(). Autosave is not rescheduled, and one armed only by a
        // snapshot is cancelled, to avoid retry loops on permission errors.
        if (!hasUnsubmittedEdit) cancelAutosave()
        // Without a local edit, a newer batch replaced this one: report the
        // failure, but there is nothing to retry.
        state.writeError = state.localState === undefined ? undefined : error
        state.error = error
        store.reportError(error, {
            type: 'collection',
            path: collectionPath,
            operation: 'write',
        })
        notify()
    }

    const sync = async (): Promise<void> => {
        if (!state.localState) return
        // syncState is guaranteed defined here: every mutation that can set
        // localState bails when syncState is undefined. This guard is purely
        // defensive against a direct sync() call after stop().
        if (state.syncState === undefined) return
        hasUnsubmittedEdit = false

        const syncState = state.syncState
        const localState = state.localState
        // A document whose delete was rejected is not in the view, but bringing
        // it back locally is not an edit. See getLocalEdits.
        const expected = getExpectedView(
            state,
            { ...syncState, ...state.viewBeforeRejection },
            operations
        )
        // See document.ts. An explicit add() creates the document in any case.
        for (const docId of Object.keys(localState)) {
            if ((expected && docId in expected) || recreatedIds.has(docId))
                continue
            const pendingDelete = findPendingDelete(
                state,
                (view) => view[docId]
            )
            if (pendingDelete && docId in (pendingDelete.base ?? {})) {
                await pendingDelete.whenShown
                return sync()
            }
        }

        const pendingRollback = state.pendingRollbacks.at(-1)
        const view = state.viewBeforeRejection
        const isRestoring =
            view !== undefined &&
            Object.keys(localState).some(
                (docId) =>
                    docId in syncState &&
                    !(docId in view) &&
                    !recreatedIds.has(docId)
            )
        if (pendingRollback && isRestoring) {
            await pendingRollback.whenRolledBack
            return sync()
        }

        if (isEditUnchanged()) {
            dropEdit()
            return
        }

        // A document that a write in flight creates exists from then on. An edit
        // of it must not create it again after another client's delete.
        const base = { ...getWriteBase(syncState, expected, localState) }
        for (const docId of Object.keys(localState)) {
            if (docId in syncState) continue
            const created =
                state.unreportedWrites.length > 0 && !recreatedIds.has(docId)
                    ? expected?.[docId]
                    : undefined
            if (created) base[docId] = created
            else delete base[docId]
        }
        const diff = computeDiff<FirestoreObject>(base, localState)
        // See document.ts.
        if (isViewPending(state) && isDiffEmpty(diff)) return

        // Snapshot exactly what we're committing so the next snapshot's rebase
        // can recognize committed FieldValue sentinels and drop them. Captured
        // before the await because localState may be re-edited mid-flight.
        const committing = deepClone(state.localState)
        const submission = trackWrite(
            state,
            {
                base,
                payload: committing,
                replacesDocument: false,
                retriedError: state.writeError,
            },
            syncState,
            // See document.ts.
            state.pendingRollbacks.length === 0
                ? (state.viewBeforeRejection ?? syncState)
                : syncState,
            expected,
            operations
        )

        try {
            const send = async () => {
                const batch = writeBatch(firestore)
                const deleteFieldSentinel = deleteField()

                for (const [docId, docDiff] of Object.entries(diff)) {
                    const docRef = doc(collectionRef, docId)

                    // Check if this is a delete operation
                    if (
                        docDiff !== null &&
                        typeof docDiff === 'object' &&
                        'isEqual' in docDiff &&
                        typeof docDiff.isEqual === 'function' &&
                        (docDiff as { isEqual: (v: unknown) => boolean }).isEqual(deleteFieldSentinel)
                    ) {
                        batch.delete(docRef)
                    } else if (!(docId in base)) {
                        // New document, or one that the previous batch deletes -
                        // use set to create it. The payload is the whole document:
                        // docDiff can hold a deleteField(), which set rejects, when
                        // a rejected creation lost a field.
                        batch.set(
                            docRef,
                            computeDiff<FirestoreObject>(
                                {},
                                localState[docId]
                            ) as Record<string, unknown>
                        )
                    } else {
                        // Existing document — use update with the variadic
                        // FieldPath form (not a flattened dotted-key object) so a
                        // "." inside a map key (e.g. an email key `a@b.com`) stays a
                        // literal segment instead of being re-parsed as a path
                        // separator. update still fails if the doc doesn't exist, so
                        // deleted docs are not accidentally recreated.
                        const args = diffToFieldPathArgs(
                            docDiff as Record<string, unknown>
                        )
                        if (args.length) {
                            batch.update(
                                docRef,
                                ...(args as [
                                    string | FieldPath,
                                    unknown,
                                    ...unknown[]
                                ])
                            )
                        }
                    }
                }

                await batch.commit()
            }
            await submitWrite(
                firestore,
                state,
                submission,
                send,
                () => {
                    // After stop() no snapshot shows this write. Otherwise it
                    // repeats a write that was rejected since, so now its
                    // result holds on its own.
                    if (unsubscribeListener && !state.viewBeforeRejection)
                        return
                    state.syncState = operations.apply(
                        state.syncState,
                        submission
                    )
                    if (
                        unsubscribeListener &&
                        submission.retriedError &&
                        !state.outstandingWrites.includes(submission)
                    ) {
                        confirmView(submission)
                    }
                },
                settleUnchangedEdits
            )
        } catch (error) {
            console.error('Collection sync failed:', error)
            const later = settleOutstandingWrite(
                state.outstandingWrites,
                submission
            )
            handleWriteRejection(error as Error, submission, later)
            return
        }
        settleOutstandingWrite(state.outstandingWrites, submission)
        handleWriteSuccess(submission)
    }

    const handleSnapshot = (
        snapshotState: Record<string, TData>,
        shown: OutstandingWrite<Record<string, TData>> | undefined,
        // Whether this is the last view again, and not a new snapshot.
        isReplay = false
    ) => {
        // `prevSync` is the BASELINE: the server snapshot our pending local
        // edits are measured against. Advanced to `newSyncState` here, after
        // capturing it for the rebase below.
        const prevSync = state.syncState
        const currentLocal = state.localState
        // Every snapshot delivers new objects for every document. Reuse each
        // object that is equal to the current view, so a snapshot that changes
        // one document (or confirms our own write) leaves the rest untouched.
        const newSyncState = replaceEqualDeep(
            currentLocal ?? prevSync,
            snapshotState
        )
        state.syncState = newSyncState

        const {
            confirmed,
            rejection,
            submitted,
            expected: pendingView,
        } = acceptSnapshot(
            state,
            newSyncState,
            shown,
            operations,
            isReplay
        )
        const isBehind = isViewPending(state)
        for (const docId of recreatedIds) {
            if (docId in newSyncState) recreatedIds.delete(docId)
        }

        // Capture and consume the last committed batch before the rebase: a
        // FieldValue sentinel present in this payload has landed on the server,
        // so the rebase must drop it rather than re-derive it (see below).
        const committed = state.committedWrite
        if (!isBehind) state.committedWrite = undefined

        // The rebase below runs on EVERY snapshot using `prevSync` as the
        // baseline, not only the one confirming an inflight write. Previously a
        // snapshot from another client left `localState` on a stale base, so
        // the next sync re-wrote untouched fields (collaborator clobber) and
        // recreated remotely-deleted docs (delete resurrection).
        if (currentLocal !== undefined && prevSync !== undefined) {
            // Field-level merge: re-derive the user's OWN edits relative to the
            // baseline and re-apply only those over the new server truth. While
            // a newer batch's snapshot is still to come, that batch is the
            // baseline instead — see document.ts.
            const userEdits = isBehind
                ? {}
                : getLocalEdits(prevSync, currentLocal)
            // Drop FieldValue sentinels we already committed: the server has
            // resolved them, so newSyncState is the truth. Without this a
            // sentinel never compares equal to its resolved value and would be
            // re-derived and re-written on every snapshot forever.
            dropCommittedSentinels(
                userEdits as Record<string, unknown>,
                committed as Record<string, unknown> | undefined
            )
            // See document.ts.
            const target = confirmed ?? newSyncState
            const expected = (isBehind && pendingView) || target
            let rebased = applyDiff(
                expected as FirestoreObject,
                userEdits
            ) as Record<string, TData>

            if (submitted !== undefined) {
                // Preserve edits made after sync(), including a return to the
                // previous snapshot's value (absent from userEdits above).
                // See document.ts.
                rebased = applyDiff(
                    rebased,
                    computeDiff(submitted, currentLocal)
                )
            }

            // A document restored after its delete is whole in `rebased`. See
            // document.ts.
            if (submitted && !shown && !isReplay) {
                for (const [docId, doc] of Object.entries(target)) {
                    const restored = rebased[docId]
                    const before = prevSync[docId]
                    if (docId in submitted || !restored || !before) continue
                    rebased = {
                        ...rebased,
                        [docId]: revertChange(restored, doc, before, true),
                    }
                }
            }

            // Deletes always win (Bug 2). A doc that existed in the baseline
            // but is gone from the server was deleted remotely → drop it and
            // any pending local edits to it, and never recreate it. This is
            // unconditional: classified against the baseline, not the rebased
            // result, so a stale local copy can't resurrect a deleted doc. Only
            // our own delete is not remote: a local copy is then an undo of it,
            // or a newer batch creates the doc again. An explicit add() after a
            // local delete is a new doc and stays too.
            const remotelyDeleted = Object.keys(prevSync).filter(
                (docId) =>
                    !(docId in newSyncState) &&
                    !(docId in expected) &&
                    !(docId in target) &&
                    docId in rebased &&
                    !recreatedIds.has(docId) &&
                    !isOwnDelete(shown, (view) => view[docId])
            )
            const withoutDeleted = withoutDocs(rebased, remotelyDeleted)

            // Re-add ids (applyDiff may have introduced docs from the snapshot
            // and merged edits onto them), then keep the identity of every
            // pending document the rebase left unchanged.
            const rebasedLocalState = replaceEqualDeep(
                currentLocal,
                withDocIds(withoutDeleted)
            )

            // If the rebase leaves nothing that differs from the server, the
            // edits are fully absorbed → drop localState so isSynced flips back
            // to true and no redundant write is queued.
            state.localState =
                !isBehind &&
                isDeepEqual(rebasedLocalState, newSyncState) &&
                isDeepEqual(rebasedLocalState, target)
                    ? undefined
                    : rebasedLocalState
        }

        // A snapshot supersedes any previous read error. A write error stays
        // until its edits are saved or gone — see document.ts.
        state.viewBeforeRejection = undefined
        settleWriteError()
        state.error = state.writeError

        takeBackRejected(confirmed, rejection)

        if (minLoadTimeElapsed) {
            state.isLoading = false
        }
        loaded = true

        // If a rebase produced fresh local edits, ensure they flush. The
        // user's update() during the inflight write already scheduled an
        // autosave, so this is mostly defensive. Edits whose batch was rejected
        // wait for an explicit retry instead.
        scheduleAutosaveOfEdits()

        notifySnapshot()
    }

    const handleError = (error: Error) => {
        isListenerEnded = true
        if (isStopped) {
            detach()
        } else if (retryOnError) {
            console.warn('Collection listener error, retrying:', error)
            retryTimeout = setTimeout(() => {
                stop()
                load()
            }, retryInterval)
        } else {
            state.error = error
            // Don't leave consumers stuck on a loading spinner — the listener
            // has reported a terminal error, so loading is done.
            state.isLoading = false
            loaded = true
            store.reportError(error, {
                type: 'collection',
                path: collectionPath,
                operation: 'read',
            })
            notify()
        }
    }

    const startListener = () => {
        loaded = false
        isListenerEnded = false

        const q = buildCollectionQuery(
            collectionRef,
            definitionConstraints,
            extraConstraints
        )

        unsubscribeListener = onSnapshot(
            q,
            (snapshot) => {
                const snapshotState: Record<string, TData> = {}
                for (const docSnap of snapshot.docs) {
                    snapshotState[docSnap.id] = {
                        ...(docSnap.data() as TData),
                        id: docSnap.id,
                    }
                }
                handleSnapshot(snapshotState, takeShownWrite(state))
            },
            handleError
        )
    }

    const detach = () => {
        unsubscribeListener?.()
        unsubscribeListener = null
    }

    // See document.ts.
    const detachWhenSettled = (): void => {
        if (!isStopped) return
        const pendingDeletes = getPendingDeletes(state, operations)
        if (pendingDeletes && !isListenerEnded)
            void pendingDeletes.then(detachWhenSettled)
        else detach()
    }

    const load = () => {
        // Listener-level idempotency so the hook can safely call load() on
        // every mount (including Strict Mode's mount-cleanup-remount cycle).
        if (unsubscribeListener && !isStopped) return
        const wasStopped = isStopped
        isStopped = false
        minLoadTimeElapsed = false
        if (!state.isActive) {
            state.isActive = true
            state.isLoading = true
            notify()
        }
        if (wasStopped) {
            store.reportSyncState(syncKey, getPublicState().isSynced)
            if (hasMissedSnapshot) notifySubscribers()
        }
        // stop() may not have removed the listener yet. Then go on with it.
        if (unsubscribeListener) scheduleAutosaveOfEdits()
        else startListener()

        // Min load time handler — tracked so stop() can cancel it.
        minLoadTimeout = setTimeout(() => {
            minLoadTimeout = null
            if (loaded) {
                state.isLoading = false
                notify()
            }
            minLoadTimeElapsed = true
        }, minLoadTime)
    }

    const stop = () => {
        isStopped = true
        if (retryTimeout) {
            clearTimeout(retryTimeout)
            retryTimeout = null
        }
        cancelAutosave()
        if (minLoadTimeout) {
            clearTimeout(minLoadTimeout)
            minLoadTimeout = null
        }
        snapshotBatcher.discardDeferred(notifySubscribers)
        // Drop this subscription's entry from the global sync-state map so
        // an unmounted hook does not leave useIsSynced stuck at false.
        store.unregisterSyncState(syncKey)
        detachWhenSettled()
    }

    const subscribe = (fn: Subscriber<CollectionState<TData>>): Unsubscribe => {
        subscribers.add(fn)
        return () => subscribers.delete(fn)
    }

    const buildHandle = (): CollectionHandle<TData> => ({
        data: getMergedData(),
        update: updateState,
        add: addDocument,
        remove: removeDocument,
        isLoaded: state.isActive && !state.isLoading,
        isActive: state.isActive,
        load,
        sync,
        error: state.error,
        ref: collectionRef,
    })

    const getHandle = (): CollectionHandle<TData> => {
        if (cachedHandle === null) {
            cachedHandle = buildHandle()
        }
        return cachedHandle
    }

    // Identity-stable like getHandle (see document.ts.getState).
    const getState = (): CollectionState<TData> => {
        if (cachedState === null) {
            cachedState = getPublicState()
        }
        return cachedState
    }

    // No constructor-side auto-start: callers (the hook for non-lazy, or
    // users directly for lazy) invoke load() to attach the listener. This
    // keeps subscription creation side-effect-free, matching document.ts.

    return {
        load,
        stop,
        subscribe,
        getState,
        getHandle,
        sync,
    }
}
