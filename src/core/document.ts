import {
    doc,
    collection,
    onSnapshot,
    setDoc,
    updateDoc,
    deleteDoc,
    DocumentReference,
    type FieldPath,
    WithFieldValue,
} from 'firebase/firestore'
import type {
    DeepPartial,
    DocumentDefinition,
    DocumentHandle,
    DocumentState,
    FirestoreObject,
    Subscriber,
    Unsubscribe,
    UpdateOptions,
} from '../types'
import type { FirestateStore } from './store'
import {
    acceptSnapshot,
    documentOperations,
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
// even when multiple instances target the same document path.
let syncKeyCounter = 0

/**
 * Options for creating a document subscription
 */
export interface DocumentOptions<TData extends FirestoreObject> {
    /** The store instance */
    store: FirestateStore
    /** Document definition from defineDocument() */
    definition: DocumentDefinition<TData>
    /**
     * Resolved document id. If omitted and `definition.id` is a string, that
     * value is used. If `definition.id` is a function, this option is required.
     */
    docId?: string
    /**
     * Resolved collection path. If omitted and `definition.collection` is a
     * string, that value is used. If `definition.collection` is a function,
     * this option is required.
     */
    collectionPath?: string
    /** Override read-only setting */
    readOnly?: boolean
    /** Callback for pushing undo actions */
    onPushUndo?: (
        undoAction: () => void,
        redoAction: () => void,
        options?: UpdateOptions
    ) => void
}

/**
 * Internal state for a document subscription.
 *
 * `localState` uses three distinct values:
 * - `undefined`: no pending local changes
 * - `null`: pending delete (the autosave-driven sync will issue deleteDoc)
 * - object: pending update/set (synced via updateDoc/setDoc)
 *
 * The same convention applies to `inflightLocalState` and `committedWrite`.
 */
interface DocumentInternalState<T extends FirestoreObject> {
    syncState: T | undefined
    localState: T | null | undefined
    isLoading: boolean
    error: Error | undefined
    /**
     * The payload of the last write the server durably accepted (set the
     * moment the write promise resolves, consumed by the next snapshot's
     * rebase). Lets the rebase recognize a committed FieldValue sentinel and
     * drop it instead of re-deriving and re-writing it forever — see
     * `dropCommittedSentinels`.
     */
    committedWrite: T | null | undefined
    /** Writes whose promise has not settled, oldest first. */
    outstandingWrites: OutstandingWrite<T>[]
    /**
     * Writes whose snapshot is still to come, oldest first. A write can settle
     * before its snapshot is delivered. `sync()` and the rebase measure newer
     * edits against the last one.
     */
    unreportedWrites: OutstandingWrite<T>[]
    /** Rejections whose rollback snapshot is still to come. */
    pendingRollbacks: Rejection<T>[]
    /**
     * Error of a rejected write whose edit is not saved yet: it is still in
     * `localState`, or a retry is outstanding. While it is set, snapshots
     * neither clear `error` nor schedule an autosave, and `isSynced` is false.
     */
    writeError: Error | undefined
    /**
     * The last snapshot data, kept when a rejected write was taken back out of
     * `syncState` and no snapshot has arrived since. Firestore sends no
     * rollback snapshot when the server already holds the rejected value, so
     * until a snapshot arrives the server may hold either this or `syncState`.
     */
    viewBeforeRejection: { data: T | undefined } | undefined
    /** Whether the pending operation is a full set (create/replace) vs a partial update */
    isSetOperation: boolean
    /** Whether local data goes back to an undo of our own delete. */
    isRestore: boolean
    /**
     * Frozen display values for `serverTimestamp()` sentinels currently
     * sitting in `localState`. Keyed by JSON-encoded path segments. Captured
     * at the moment a sentinel first appears, dropped when the sentinel leaves
     * `localState` (sync ack or overwrite). Substituted into the merged
     * view by `getMergedData` so consumers always see a renderable
     * `Timestamp`, never a raw FieldValue, while the write is in flight.
     */
    displayOverrides: Map<string, unknown>
}

/**
 * Create a document subscription.
 * This is a low-level API - prefer using useDocument hook in React.
 *
 * @example
 * ```ts
 * const subscription = createDocumentSubscription({
 *   store,
 *   definition: projectDoc,
 *   docId: '123',
 * })
 *
 * const unsubscribe = subscription.subscribe((state) => {
 *   console.log('Document state:', state)
 * })
 *
 * subscription.load()
 * ```
 */
export const createDocumentSubscription = <TData extends FirestoreObject>(
    options: DocumentOptions<TData>
): {
    /** Attach the Firestore listener */
    load: () => void
    /** Stop the Firestore listener */
    stop: () => void
    /** Subscribe to state changes */
    subscribe: (fn: Subscriber<DocumentState<TData>>) => Unsubscribe
    /** Get current state */
    getState: () => DocumentState<TData>
    /** Get document handle for updates */
    getHandle: () => DocumentHandle<TData>
    /** Force sync now */
    sync: () => Promise<void>
} => {
    const { store, definition, docId, collectionPath: resolvedCollectionPath, readOnly, onPushUndo } = options
    const { firestore, autosave: defaultAutosave, minLoadTime: defaultMinLoadTime } = store

    const {
        collection: collectionConfig,
        id,
        autosave = defaultAutosave,
        minLoadTime = defaultMinLoadTime,
        readOnly: definitionReadOnly,
        retryOnError = false,
        retryInterval = 5000,
        schema,
    } = definition

    const isReadOnly = readOnly ?? definitionReadOnly ?? false
    // Prefer the caller-resolved docId. Fall back to a string `definition.id`
    // for ergonomic direct use; if both are missing, the caller forgot to
    // resolve a function id and we surface that immediately.
    const documentId = docId ?? (typeof id === 'string' ? id : undefined)
    if (documentId === undefined) {
        throw new Error(
            `createDocumentSubscription: definition.id is a function; pass a resolved docId in options.`
        )
    }
    // Same shape as docId: prefer a caller-resolved path, fall back to a
    // string `definition.collection` for direct use. Function definitions
    // must come pre-resolved from the hook layer.
    const collectionPath = resolvedCollectionPath ?? (typeof collectionConfig === 'string' ? collectionConfig : undefined)
    if (collectionPath === undefined) {
        throw new Error(
            `createDocumentSubscription: definition.collection is a function; pass a resolved collectionPath in options.`
        )
    }

    // Create document reference
    const docRef = doc(
        collection(firestore, collectionPath),
        documentId
    ) as DocumentReference<TData>

    // Internal state
    const state: DocumentInternalState<TData> = {
        syncState: undefined,
        localState: undefined,
        isLoading: true,
        error: undefined,
        committedWrite: undefined,
        outstandingWrites: [],
        unreportedWrites: [],
        pendingRollbacks: [],
        writeError: undefined,
        viewBeforeRejection: undefined,
        isSetOperation: false,
        isRestore: false,
        displayOverrides: new Map(),
    }

    const operations = documentOperations<TData>()
    const subscribers = new Set<Subscriber<DocumentState<TData>>>()
    let unsubscribeListener: Unsubscribe | null = null
    // Whether stop() was called. The listener can still be attached: see stop().
    let isStopped = false
    // Firestore ends a listener when it reports an error.
    let isListenerEnded = false
    // Whether a snapshot after stop() changed state that no subscriber was told.
    let hasMissedSnapshot = false
    let autosaveTimeout: ReturnType<typeof setTimeout> | null = null
    // Whether an edit was made after the last sync() submitted localState.
    let hasUnsubmittedEdit = false
    let retryTimeout: ReturnType<typeof setTimeout> | null = null
    let minLoadTimeout: ReturnType<typeof setTimeout> | null = null
    let minLoadTimeElapsed = false
    let loaded = false
    // Cached handle — returns the same reference until notify() invalidates
    // it. Lets useSyncExternalStore consumers rely on handle identity.
    let cachedHandle: DocumentHandle<TData> | null = null

    // Unique key for sync tracking, scoped per-instance so multiple
    // subscriptions to the same path don't share (or clobber) one entry.
    const syncKey = `doc:${collectionPath}/${documentId}#${++syncKeyCounter}`

    const getMergedData = (): TData | undefined => {
        // null localState marks a pending delete — surface as no data.
        if (state.localState === null) return undefined
        const base = state.localState ?? state.syncState
        if (base === undefined) return undefined
        return applyOverridesAtPaths(base, state.displayOverrides)
    }

    const getPublicState = (): DocumentState<TData> => ({
        data: getMergedData(),
        isLoading: state.isLoading,
        // The completion of isLoading: the first snapshot has arrived (and any
        // minLoadTime has elapsed). isLoading already folds in both, so the
        // inverse is the "ready to render" signal.
        isLoaded: !state.isLoading,
        isSynced:
            state.localState === undefined && state.writeError === undefined,
        error: state.error,
    })

    // Last public state actually published. Used to suppress redundant
    // notifies (§3/§4 snapshot-side no-op collapse): a snapshot or write that
    // leaves every observable field unchanged must not invalidate the handle
    // or wake consumers, or the write-back render loop survives.
    let lastPublished: DocumentState<TData> | null = null
    // Cached public state — like cachedHandle, returns the same reference until
    // notify() invalidates it, so the hook layer can use getState() as a stable
    // useSyncExternalStore snapshot.
    let cachedState: DocumentState<TData> | null = null

    const publicStateChanged = observableStateChanged

    // Makes the current state visible to getState()/getHandle(). Returns
    // whether anything observable changed.
    const publishState = (): boolean => {
        // State is structurally shared between syncState, localState, and
        // every published snapshot, so it must never be mutated in place.
        freezeDeepInDevelopment(state.syncState)
        freezeDeepInDevelopment(state.localState)
        // Reconcile display overrides against the current localState
        // before publishing — captures Timestamp.now() for any newly
        // arrived serverTimestamp() sentinel and drops entries whose
        // sentinels have been overwritten or acked away.
        reconcileDisplayOverrides(
            state.localState && typeof state.localState === 'object'
                ? (state.localState as Record<string, unknown>)
                : undefined,
            state.displayOverrides
        )
        const publicState = getPublicState()
        // Snapshot-side no-op collapse: nothing a consumer can observe
        // changed → publish nothing. Keeps the cached handle identity stable
        // so useSyncExternalStore does not re-render.
        if (lastPublished !== null && !publicStateChanged(lastPublished, publicState)) {
            return false
        }
        lastPublished = publicState
        cachedHandle = null
        // Reuse the just-built state as the cached snapshot so getState() and
        // the published value share one identity-stable reference.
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

    const updateState = (
        diff: WithFieldValue<DeepPartial<TData>>,
        undoOptions: UpdateOptions = {}
    ) => {
        if (isReadOnly) return

        const currentData = getMergedData()
        if (!currentData) {
            if (process.env.NODE_ENV !== 'production') {
                console.warn(
                    `[firestate] update() on ${collectionPath}/${documentId} was ignored: there is no current data to diff against. ` +
                        `This happens when the document is still loading, has been deleted, or doesn't exist yet. ` +
                        `Use set() to create the document, or gate update calls on a non-undefined data value.`
                )
            }
            return
        }

        // Use raw localState as the mutation base so serverTimestamp() sentinels
        // in localState survive into newLocalState. getMergedData() substitutes
        // display-override Timestamps at sentinel paths, which would erase the
        // sentinel from state.localState on the next update() call.
        // applyDiff copies only the changed path, so untouched nested
        // objects keep their identity for downstream memoization.
        const rawBase = (state.localState ?? state.syncState) as TData
        const newLocalState = applyDiff(rawBase, diff)

        // No-op collapse (§3): a write whose merged result equals the current
        // view must produce NO new state identity, undo entry, notify, or
        // autosave — otherwise the write-back render loop survives. Compare
        // raw states (decides whether to STORE); valuesEqualForNoOp closes the
        // NaN and explicit-undefined gaps that let the loop slip past a naive
        // equality check.
        if (valuesEqualForNoOp(rawBase, newLocalState)) {
            return
        }

        // Push undo eagerly against the pre-mutation state. Cmd+Z within the
        // autosave window pops this entry, applies the inverse via updateState,
        // and the sync() no-op shortcut absorbs the resulting same-as-syncState
        // case without a Firestore write.
        if (undoOptions?.undoable !== false && onPushUndo) {
            const undoDiff = computeDiff(
                newLocalState as FirestoreObject,
                rawBase as FirestoreObject
            )
            const redoDiff = computeDiff(
                rawBase as FirestoreObject,
                newLocalState as FirestoreObject
            )
            onPushUndo(
                () => updateState(undoDiff as WithFieldValue<DeepPartial<TData>>, { undoable: false }),
                () => updateState(redoDiff as WithFieldValue<DeepPartial<TData>>, { undoable: false }),
                undoOptions
            )
        }

        state.localState = newLocalState
        state.isSetOperation = false

        hasUnsubmittedEdit = true
        notify()
        scheduleAutosave()
    }

    const setData = (
        data: TData,
        undoOptions: UpdateOptions = {},
        isRestore = false
    ) => {
        if (isReadOnly) return

        // Use schema.parse as a validation guard — throw on bad input — but
        // discard the parsed result and store the caller's original object.
        // Storing parsed output would (a) silently drop unknown keys via
        // Zod's default `.strip()` behavior, and (b) cause undo/redo replay
        // through this same path to re-apply any schema transforms a second
        // time. Partial update() diffs are intentionally NOT validated:
        // diffs commonly carry Firestore sentinels (serverTimestamp,
        // arrayUnion, deleteField) that aren't representable in a strict
        // schema.
        if (schema) schema.parse(data)

        const currentData = getMergedData()

        // No-op collapse (§3): a set() whose payload equals the current stored
        // value is a complete no-op. Skip only when there IS a current value —
        // a set against undefined data is a creation and must proceed. Compare
        // raw state so a held serverTimestamp() sentinel isn't masked by its
        // display Timestamp.
        if (
            currentData !== undefined &&
            valuesEqualForNoOp(state.localState ?? state.syncState, data)
        ) {
            return
        }

        // Push undo eagerly. A set against undefined data is a creation;
        // its undo is a delete. Otherwise we restore the prior snapshot via
        // setData, which is symmetric and handles full-replace semantics
        // (including field removals) correctly.
        if (undoOptions?.undoable !== false && onPushUndo) {
            const dataForRedo = deepClone(data)
            if (currentData === undefined) {
                onPushUndo(
                    () => deleteDocument({ undoable: false }),
                    () => setData(dataForRedo, { undoable: false }),
                    undoOptions
                )
            } else {
                // Snapshot raw localState so the restore payload contains
                // serverTimestamp() sentinels, not the frozen Timestamps that
                // getMergedData() substitutes for display purposes.
                const dataToRestore = deepClone((state.localState ?? state.syncState) as TData)
                onPushUndo(
                    () => setData(dataToRestore, { undoable: false }),
                    () => setData(dataForRedo, { undoable: false }),
                    undoOptions
                )
            }
        }

        state.localState = deepClone(data)
        state.isSetOperation = true
        state.isRestore = isRestore

        hasUnsubmittedEdit = true
        notify()
        scheduleAutosave()
    }

    const setDocument = (data: TData, options?: UpdateOptions) =>
        setData(data, options)

    const deleteDocument = (undoOptions: UpdateOptions = {}) => {
        if (isReadOnly) return

        const currentData = getMergedData()
        // Nothing to delete — bail rather than queueing a no-op deleteDoc.
        if (currentData === undefined) {
            return
        }

        // Push undo against the pre-delete data (which includes any pending
        // local edits at this moment).
        if (undoOptions?.undoable !== false && onPushUndo) {
            // Snapshot raw localState — same reason as in setData above.
            const dataToRestore = deepClone((state.localState ?? state.syncState) as TData)
            onPushUndo(
                () => setData(dataToRestore, { undoable: false }, true),
                () => deleteDocument({ undoable: false }),
                undoOptions
            )
        }

        // Mark localState as a pending delete and let scheduleAutosave drive
        // the actual deleteDoc call — same flow as set/update.
        state.localState = null
        state.isSetOperation = false
        state.isRestore = false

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

    // A write error lives as long as its edit is unsaved. A retry's echo absorbs
    // the edit before the server accepts it, so an outstanding retry counts too.
    const settleWriteError = () => {
        if (state.localState === undefined && !isRetrying()) clearWriteError()
    }

    // The user's own edits relative to `baseline`. Until a snapshot confirms the
    // rollback of a rejected write, the server may still hold what the listener
    // last showed, so a difference from that view is an edit as well.
    const getLocalEdits = (baseline: TData, local: TData) => {
        const edits = computeDiff(baseline, local)
        const view = state.viewBeforeRejection?.data
        return view ? mergeDiffs<TData>(edits, computeDiff(view, local)) : edits
    }

    // What the listener ends on once it has shown every write in flight.
    const getExpected = () =>
        getExpectedView(
            state,
            state.viewBeforeRejection?.data ?? state.syncState,
            operations
        )

    // A write in flight no longer changes the view, or a rollback has passed.
    const settleUnchangedEdit = () => {
        if (
            !unsubscribeListener ||
            state.pendingRollbacks.length > 0 ||
            !isEditUnchanged()
        )
            return
        // No save resolved an error, so keep showing it until the next snapshot.
        if (!isRetrying()) state.writeError = undefined
        dropEdit()
    }

    // Submit `payload` and track it until its promise settles.
    const submit = async (
        base: TData | undefined,
        payload: TData | null,
        replacesDocument: boolean,
        write: () => Promise<void>
    ) => {
        const submission = trackWrite(
            state,
            { base, payload, replacesDocument, retriedError: state.writeError },
            state.syncState,
            // A pending rollback brings back syncState.
            state.viewBeforeRejection && state.pendingRollbacks.length === 0
                ? state.viewBeforeRejection.data
                : state.syncState,
            getExpected(),
            operations
        )

        try {
            await submitWrite(
                firestore,
                state,
                submission,
                write,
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
                settleUnchangedEdit
            )
        } catch (error) {
            console.error('Sync failed:', error)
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

    const handleWriteSuccess = (accepted: OutstandingWrite<TData>) => {
        const { payload, retriedError } = accepted
        accepted.isAccepted = true
        // It can send a rejected edit again, which then stays.
        const view = state.viewBeforeRejection?.data
        if (view && state.pendingRollbacks.length > 0) {
            state.syncState = getRolledBackView(state, view, operations)
        }
        // The server durably accepted this payload. Record it so the next
        // snapshot's rebase can recognize committed FieldValue sentinels
        // (serverTimestamp, increment, …) and drop them instead of
        // re-deriving and re-writing them forever.
        if (payload !== null) state.committedWrite = payload

        if (retriedError === undefined || !unsubscribeListener) return

        // The retry carried every pending edit, so an error from before it is
        // resolved. A write rejected during the retry keeps its own error
        // while its edit is unsaved.
        if (state.writeError === retriedError) clearWriteError()
        else settleWriteError()
        confirmView(accepted)
    }

    // The server accepted a retry, so the last view holds. If the snapshot of
    // that retry or a rollback is still to come, it decides instead.
    const confirmView = async (
        accepted: OutstandingWrite<TData>
    ): Promise<void> => {
        const view = state.viewBeforeRejection
        const pendingRollback =
            view && findPendingRollback(state, view.data, operations)
        if (pendingRollback) {
            notify()
            await pendingRollback.whenRolledBack
            if (!unsubscribeListener || state.viewBeforeRejection !== view) return
            return confirmView(accepted)
        }
        if (view === undefined || isWritePending(state, accepted)) {
            notify()
        } else if (view.data === undefined) {
            handleMissingDocument(accepted, true)
        } else {
            handleSnapshot(view.data, accepted, true)
        }
    }

    // Replace the confirmed state with `rolledBack`, which no longer has a
    // rejected write, and keep what the user sees as a local edit. Otherwise
    // the rollback snapshot looks like a server change and drops the edit.
    const takeBack = (
        rolledBack: TData | undefined,
        rejected: OutstandingWrite<TData>
    ) => {
        const view = state.syncState
        if (isDeepEqual(rolledBack, view)) return
        state.viewBeforeRejection ??= { data: view }
        state.syncState = rolledBack
        if (state.localState === undefined) {
            state.localState = view ?? null
            state.isSetOperation = rejected.replacesDocument
        }
    }

    // The rollback of a rejected delete brings the document back. When Firestore
    // raised none, another client had deleted the document first.
    const handleRolledBack = () => {
        const view = state.viewBeforeRejection
        if (
            unsubscribeListener &&
            state.pendingRollbacks.length === 0 &&
            view &&
            view.data === undefined &&
            state.syncState !== undefined
        ) {
            handleMissingDocument(undefined)
        } else {
            settleUnchangedEdit()
        }
    }

    // A snapshot raised before a rejection still shows the rejected write. The
    // rollback comes later, so this snapshot saves nothing.
    const takeBackRejected = (
        confirmed: TData | undefined,
        rejection: Rejection<TData> | undefined
    ) => {
        if (!rejection) return
        takeBack(confirmed, rejection.rejected)
        if (!state.viewBeforeRejection) return
        state.writeError = rejection.error
        state.error = rejection.error
    }

    // Whether the local edit matches what the listener ends on, so there is
    // nothing to write. An undo of a pending edit brings localState back here.
    const isEditUnchanged = (): boolean => {
        const view = state.viewBeforeRejection
        // `null` deletes the document, which matches a missing one.
        const local = state.localState ?? undefined
        return (
            state.localState !== undefined &&
            !isViewPending(state) &&
            isDeepEqual(local, state.syncState) &&
            (view === undefined || isDeepEqual(local, view.data))
        )
    }

    const dropEdit = () => {
        state.localState = undefined
        state.isSetOperation = false
        state.isRestore = false
        settleWriteError()
        notify()
    }

    const handleWriteRejection = (
        error: Error,
        rejected: OutstandingWrite<TData>,
        later: OutstandingWrite<TData>[]
    ) => {
        noteRejection(
            firestore,
            state,
            { rejected, later, error },
            operations,
            handleRolledBack
        )

        // When the listener has shown this write, syncState has the edit. Otherwise
        // the late snapshot takes it back. A missing document counts in any case:
        // the rollback tells whether this delete was the reason. After stop() no
        // one can retry, and a restored edit would leave useIsSynced stuck at
        // false.
        if (
            unsubscribeListener &&
            (rejected.reported || rejected.payload === null)
        ) {
            takeBack(
                operations.rollBack(
                    state.syncState,
                    rejected,
                    later.filter((write) => write.reported)
                ),
                rejected
            )
        }

        // Surface to React: handle.error reflects the failure and the
        // listener will keep state.localState so consumers can retry by
        // calling sync() or by issuing another update. Autosave is not
        // rescheduled, and one armed only by a snapshot is cancelled, to avoid
        // retry loops on permission errors — that policy is left to the
        // consumer.
        if (!hasUnsubmittedEdit) cancelAutosave()
        // Without a local edit, a newer write replaced this one: report the
        // failure, but there is nothing to retry.
        state.writeError = state.localState === undefined ? undefined : error
        state.error = error
        store.reportError(error, {
            type: 'document',
            path: `${collectionPath}/${documentId}`,
            operation: 'write',
        })
        notify()
    }

    const sync = async (): Promise<void> => {
        if (state.localState === undefined) {
            return
        }
        hasUnsubmittedEdit = false

        const expected = getExpected()

        // An undo of our delete creates the document again only if it was our
        // delete. Wait until Firestore has shown who deleted it. stop() keeps
        // the listener until then, so this also holds after it.
        const pendingDelete =
            expected === undefined && state.isRestore
                ? findPendingDelete(state, (view) => view)
                : undefined
        if (pendingDelete) {
            await pendingDelete.whenShown
            return sync()
        }
        // The same after its rejection, until the rollback has passed.
        const pendingRollback = state.pendingRollbacks.at(-1)
        const view = state.viewBeforeRejection
        if (pendingRollback && view && !view.data && state.isRestore) {
            await pendingRollback.whenRolledBack
            return sync()
        }
        if (isEditUnchanged()) {
            dropEdit()
            return
        }

        // Pending delete — issue deleteDoc and let the listener confirm via
        // handleMissingDocument. Undo was already pushed at mutation time.
        if (state.localState === null) {
            await submit(state.syncState, null, false, () => deleteDoc(docRef))
            return
        }

        // A creation occurs when there's no server state to diff against —
        // either the user explicitly called set() to create the document, or
        // the listener has reported the doc as missing. In both cases we use
        // setDoc.
        // Keep the explicit set intent until it is absorbed by a snapshot.
        // A missing snapshot during this write must not mistake it for a
        // field edit and discard an intentional creation/restore. While an undo
        // of our delete has the document back already, because the delete was
        // rejected or the undo is in flight, the rest is an edit: setDoc would
        // create the document again after another client's delete.
        const localState = state.localState
        let base = state.syncState
        if (base) base = expected && getWriteBase(base, expected, localState)
        else if (state.unreportedWrites.length) base = expected
        const useSetDoc =
            base === undefined ||
            (!state.isRestore && (state.isSetOperation || !state.syncState))
        const diff = base && computeDiff(base, localState)
        // The writes in flight already carry every edit. Keep them until the
        // last snapshot arrives, or an older one would show in between.
        const isInFlight = useSetDoc
            ? isDeepEqual(localState, expected)
            : diff !== undefined && isDiffEmpty(diff)
        if (isViewPending(state) && isInFlight) return

        // Snapshot exactly what we're committing so the next snapshot's rebase
        // can recognize committed FieldValue sentinels and drop them. It is
        // passed along, NOT read back from shared state after the await,
        // because Firestore fires a local-cache echo snapshot
        // (hasPendingWrites: true) before this write acks, and handleSnapshot
        // takes it off state.unreportedWrites. Mirrors collection.ts.
        await submit(base, deepClone(localState), useSetDoc, async () => {
            if (useSetDoc) {
                // Full set / creation — use setDoc to create or completely
                // replace the document.
                await setDoc(docRef, localState)
                return
            }
            // Partial update — use updateDoc with the variadic FieldPath
            // form (not a flattened dotted-key object) so that a "." inside
            // a map key (e.g. an email key `a@b.com`) is preserved as a
            // literal segment instead of being re-parsed as a path
            // separator. updateDoc still fails if the document doesn't
            // exist, so deleted docs are not accidentally recreated.
            const args = diffToFieldPathArgs(diff as Record<string, unknown>)
            if (args.length) {
                await updateDoc(
                    docRef,
                    ...(args as [string | FieldPath, unknown, ...unknown[]])
                )
            }
        })
    }

    // A snapshot supersedes any previous read error. A write error stays until
    // its edit is saved or gone, or the rollback snapshot that follows a
    // rejection would hide the failure at once.
    const settleRejectionAfterSnapshot = () => {
        state.viewBeforeRejection = undefined
        settleWriteError()
        state.error = state.writeError
    }

    const handleSnapshot = (
        snapshotData: TData,
        shown: OutstandingWrite<TData> | undefined,
        // Whether this is the last view again, and not a new snapshot.
        isReplay = false
    ) => {
        // `prevSync` is the BASELINE: the server snapshot our pending local
        // edits are measured against. We advance it to `newSyncData` below,
        // after using it to re-derive the user's own edits.
        const prevSync = state.syncState
        const currentLocal = state.localState
        // Every snapshot delivers new objects. Reuse each nested object that
        // is equal to the current view, so unchanged fields keep their identity.
        const newSyncData = replaceEqualDeep(
            currentLocal ?? prevSync,
            snapshotData
        )
        state.syncState = newSyncData

        const { confirmed, rejection, submitted, expected } = acceptSnapshot(
            state,
            newSyncData,
            shown,
            operations,
            isReplay
        )
        const isBehind = isViewPending(state)

        // The rebase below runs on EVERY snapshot, using `prevSync` as the
        // baseline, regardless of whether one of our own writes happened to be
        // in flight. This is the fix for the collaborator-clobber class of bugs
        // — previously the rebase only ran while a write was in flight, so a
        // snapshot from another client left `localState` sitting on a stale
        // base.
        //
        // Capture and consume the last committed write before the rebase: a
        // FieldValue sentinel present in this payload has landed on the server,
        // so the rebase must drop it rather than re-derive it (see below).
        const committed = state.committedWrite
        if (!isBehind) state.committedWrite = undefined

        if (currentLocal === null) {
            // Pending delete — our delete intent is the latest word. The doc
            // is still present on the server here; preserve the tombstone so
            // the next sync issues deleteDoc.
        } else if (isBehind) {
            // A newer write's snapshot is still to come. Keep that write and
            // the edits made after it, even if they now match the server: the
            // newer snapshot would otherwise replace them.
            if (currentLocal === undefined) {
                // Nothing to keep.
            } else if (submitted && expected) {
                state.localState = replaceEqualDeep(
                    currentLocal,
                    applyDiff(expected, computeDiff(submitted, currentLocal))
                )
            } else if (prevSync && !shown && !isReplay) {
                // After a delete, local data is a restore of the whole
                // document. Take over only what another client changed.
                state.localState = replaceEqualDeep(
                    currentLocal,
                    revertChange(
                        currentLocal,
                        confirmed ?? newSyncData,
                        prevSync,
                        true
                    )
                )
            }
        } else if (currentLocal !== undefined && prevSync !== undefined) {
            // Field-level merge (Bug 1 fix). Re-derive the user's OWN edits
            // relative to the baseline, then re-apply only those over the new
            // server truth. Untouched fields follow the server; the client's
            // actual edits survive. Same-field concurrent edits stay
            // last-write-wins — the local edit is preserved and re-sent on the
            // next sync.
            const userEdits = getLocalEdits(prevSync, currentLocal)
            // Drop FieldValue sentinels we already committed: they've been
            // resolved by the server, so newSyncData is the truth. Without
            // this a sentinel never compares equal to its resolved value and
            // would be re-derived and re-written on every snapshot forever.
            dropCommittedSentinels(
                userEdits as Record<string, unknown>,
                committed as Record<string, unknown> | null | undefined
            )
            // A snapshot raised before a rollback still shows the rejected
            // values. An edit that takes them back must not follow it.
            const target = confirmed ?? newSyncData
            let rebasedLocalState = applyDiff(target, userEdits)
            if (submitted !== undefined) {
                // Edits made after sync() must also be measured against what
                // the newest write shows. A return to prevSync is invisible in
                // userEdits, but must still override this write's echo.
                rebasedLocalState = applyDiff(
                    rebasedLocalState,
                    computeDiff(submitted, currentLocal)
                )
            }
            // If the rebase leaves nothing that differs from the server, the
            // edit has been fully absorbed → drop localState so isSynced flips
            // back to true and no redundant write is queued.
            const absorbed =
                isDeepEqual(rebasedLocalState, newSyncData) &&
                isDeepEqual(rebasedLocalState, target)
            state.localState = absorbed
                ? undefined
                : replaceEqualDeep(currentLocal, rebasedLocalState)
        } else if (
            state.writeError !== undefined &&
            currentLocal !== undefined &&
            isDeepEqual(currentLocal, newSyncData)
        ) {
            // A retried creation has landed. Normally the autosave scheduled
            // below settles a creation, but a failed edit gets none.
            state.localState = undefined
        }

        if (state.localState === undefined) {
            state.isSetOperation = false
            state.isRestore = false
        }
        settleRejectionAfterSnapshot()

        takeBackRejected(confirmed, rejection)

        if (minLoadTimeElapsed) {
            state.isLoading = false
        }
        loaded = true

        // If local edits exist and aren't currently being synced, schedule an
        // autosave. Covers the case where set() ran before the first snapshot
        // arrived and the initial sync attempt bailed early. An edit whose write
        // was rejected waits for an explicit retry instead. After stop() only a
        // save that was asked for is sent.
        scheduleAutosaveOfEdits()

        notifySnapshot()
    }

    // A document that does not exist is not an error condition — consumers
    // commonly use that state to render a "create" UI. Clear loading and
    // leave error undefined; data will be undefined via getMergedData().
    const handleMissingDocument = (
        shown: OutstandingWrite<TData> | undefined,
        isReplay = false
    ) => {
        const wasExisting = state.syncState !== undefined
        state.syncState = undefined
        const { confirmed, rejection } = acceptSnapshot(
            state,
            undefined,
            shown,
            operations,
            isReplay
        )
        const isOurs = isOwnDelete(shown, (view) => view)
        const isRecreating = isOurs && isViewPending(state)
        // Drop any committed-write record: it described a now-deleted doc and
        // must not be matched against a future recreation snapshot.
        if (!isRecreating) state.committedWrite = undefined

        // A remote delete wins over pending field edits, just as it does for
        // collections. Otherwise update undo/redo would still see current data
        // and the next sync would recreate it. Preserve an explicit set and
        // local creations that have never had a server baseline. An undo of our
        // own delete is kept only if it was our delete. A delete made after that
        // undo is kept until the recreated document is gone as well.
        if (
            state.localState === null
                ? !isRecreating
                : wasExisting &&
                  !isOurs &&
                  (!state.isSetOperation || state.isRestore)
        ) {
            state.localState = undefined
            state.isSetOperation = false
            state.isRestore = false
            cancelAutosave()
        }
        settleRejectionAfterSnapshot()
        takeBackRejected(confirmed, rejection)

        if (minLoadTimeElapsed) {
            state.isLoading = false
        }
        loaded = true
        notifySnapshot()
    }

    const handleError = (error: Error) => {
        isListenerEnded = true
        if (isStopped) {
            detach()
        } else if (retryOnError) {
            console.warn('Document listener error, retrying:', error)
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
                type: 'document',
                path: `${collectionPath}/${documentId}`,
                operation: 'read',
            })
            notify()
        }
    }

    const load = () => {
        if (unsubscribeListener && !isStopped) return

        const wasStopped = isStopped
        isStopped = false
        minLoadTimeElapsed = false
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

    const startListener = () => {
        loaded = false
        isListenerEnded = false
        unsubscribeListener = onSnapshot(
            docRef,
            (snapshot) => {
                const shown = takeShownWrite(state)
                if (snapshot.exists()) {
                    handleSnapshot(snapshot.data(), shown)
                } else if (shown || !snapshot.metadata.fromCache) {
                    handleMissingDocument(shown)
                }
            },
            handleError
        )
    }

    const detach = () => {
        unsubscribeListener?.()
        unsubscribeListener = null
    }

    // After stop(), keep the listener until it has shown who deleted each document
    // that a write in flight deletes. A save of an undo can wait for that, also one
    // that starts after stop(). Nobody reads the state any more.
    const detachWhenSettled = (): void => {
        if (!isStopped) return
        const pendingDeletes = getPendingDeletes(state, operations)
        if (pendingDeletes && !isListenerEnded)
            void pendingDeletes.then(detachWhenSettled)
        else detach()
    }

    const stop = () => {
        isStopped = true
        cancelAutosave()
        if (retryTimeout) {
            clearTimeout(retryTimeout)
            retryTimeout = null
        }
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

    const subscribe = (fn: Subscriber<DocumentState<TData>>): Unsubscribe => {
        subscribers.add(fn)
        return () => subscribers.delete(fn)
    }

    const buildHandle = (): DocumentHandle<TData> => ({
        data: getMergedData(),
        update: updateState,
        set: setDocument,
        delete: deleteDocument,
        isLoaded: !state.isLoading,
        sync,
        error: state.error,
        ref: docRef,
    })

    const getHandle = (): DocumentHandle<TData> => {
        if (cachedHandle === null) {
            cachedHandle = buildHandle()
        }
        return cachedHandle
    }

    // Identity-stable like getHandle: rebuilt only after notify() invalidates
    // the cache, so useSyncExternalStore can treat it as the snapshot.
    const getState = (): DocumentState<TData> => {
        if (cachedState === null) {
            cachedState = getPublicState()
        }
        return cachedState
    }

    return {
        load,
        stop,
        subscribe,
        getState,
        getHandle,
        sync,
    }
}
