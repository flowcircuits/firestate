import {
    onSnapshotsInSync,
    type Firestore,
    type WithFieldValue,
} from 'firebase/firestore'
import type { DeepPartial, FirestoreObject } from '../types'
import {
    applyDiff,
    computeDiff,
    isDeepEqual,
    revertChange,
    withSharedTransforms,
} from '../utils/diff'

/** A write sends the change from `base` to `payload`. */
interface WriteChange<T> {
    /** See {@link getWriteBase}; `undefined` is a missing document. */
    base: T | undefined
    /**
     * The state before this write, which a rejection goes back to. It differs
     * from `base` where this write sends an edit again that an older write
     * already carries.
     */
    previous: T | undefined
    /** The submitted local state; `null` is a delete. */
    payload: T | null
    /** Whether the write is a `setDoc` of the whole document. */
    replacesDocument: boolean
    /**
     * `previous` as the last snapshot shows it. A document that is missing here
     * was deleted by another client before this write.
     */
    latestPrevious: T | undefined
}

/**
 * One write handed to Firestore. For a collection, `T` is the whole `Record` of
 * documents.
 *
 * Firestore shows a write to the listener before the server accepts it, so
 * `syncState` can hold data that the server later rejects. This record keeps
 * what is needed to take that data back out.
 *
 * Firestore raises one snapshot for each change of the listener's view, in
 * order, but delivers it later. More writes, and the result of this one, can
 * come first. {@link fence} tells which snapshot belongs to which write.
 */
export interface OutstandingWrite<T> extends WriteChange<T> {
    /** Whether every snapshot from now on shows this write. */
    reported: boolean
    /**
     * Whether Firestore has delivered everything it raised before this write,
     * and not yet everything it raised for it. A snapshot now is its own.
     */
    isShowing: boolean
    /** Resolves once this write is shown, or is known to raise no snapshot. */
    whenShown: Promise<void>
    onShown: () => void
    /**
     * What the listener shows before and after this write (`undefined` is a
     * missing document), on top of the older writes it has not shown yet.
     */
    predicted: { before: T | undefined; after: T | undefined }
    /**
     * Writes rejected after this one was submitted and before it was shown. The
     * snapshot of this write still shows them; a rollback snapshot follows it.
     */
    rejections: Rejection<T>[]
    isRejected: boolean
    isAccepted: boolean
    /** The earlier write error this write retries, if any. */
    retriedError: Error | undefined
}

export interface Rejection<T> {
    rejected: OutstandingWrite<T>
    /** The unsettled writes submitted after it, oldest first. */
    later: OutstandingWrite<T>[]
    error: Error
    /** Resolves once the rollback was delivered, if there is one. */
    whenRolledBack: Promise<void>
}

/** The writes of one subscription, oldest first. */
interface WriteLists<T> {
    /** Writes whose promise has not settled. */
    outstandingWrites: OutstandingWrite<T>[]
    /** Writes whose snapshot Firestore may still deliver. */
    unreportedWrites: OutstandingWrite<T>[]
    /**
     * Rejections whose rollback snapshot is still to come. Until then every
     * snapshot still shows the rejected write, another client's change too.
     */
    pendingRollbacks: Rejection<T>[]
}

/** How a document or a collection view changes with a write. */
interface WriteOperations<T> {
    /** Whether the write deletes a document. */
    deletes: (write: WriteChange<T>) => boolean
    /** The view the listener shows once `write` is applied to `view`. */
    apply: (view: T | undefined, write: WriteChange<T>) => T | undefined
    /**
     * The view the listener shows after Firestore rolls back `rejected`: undo
     * that write, then put back each `later` write. With `onlyShown`, change
     * only the paths where `view` still shows the rejected value and no later
     * write set it as well. The server accepted the `repeats`, but a snapshot
     * has not shown them yet. Keep each value that one of them sends again.
     */
    rollBack: (
        view: T | undefined,
        rejected: WriteChange<T>,
        later: ReadonlyArray<WriteChange<T>>,
        onlyShown?: boolean,
        repeats?: ReadonlyArray<WriteChange<T>>
    ) => T | undefined
}

/**
 * Take `rejections` out of `view`, which shows the writes up to `last`, or
 * without `last` the writes a snapshot has shown or the server accepted.
 */
const withoutRejections = <T>(
    view: T | undefined,
    rejections: ReadonlyArray<Rejection<T>>,
    last: OutstandingWrite<T> | undefined,
    { rollBack }: WriteOperations<T>
): T | undefined => {
    const rejected = new Set(rejections.map((rejection) => rejection.rejected))
    return rejections.reduceRight<T | undefined>((current, rejection) => {
        const later = last
            ? rejection.later.slice(0, rejection.later.indexOf(last) + 1)
            : rejection.later.filter((write) => write.reported)
        return rollBack(
            current,
            rejection.rejected,
            later.filter((write) => !rejected.has(write)),
            true,
            last
                ? []
                : rejection.later.filter(
                      (write) => write.isAccepted && !write.reported
                  )
        )
    }, view)
}

/** `view`, which the listener shows now, after every pending rollback. */
export const getRolledBackView = <T>(
    { pendingRollbacks }: WriteLists<T>,
    view: T | undefined,
    operations: WriteOperations<T>
): T | undefined =>
    withoutRejections(view, pendingRollbacks, undefined, operations)

/** The last rejection that still changes what the listener shows, if any. */
export const findPendingRollback = <T>(
    lists: WriteLists<T>,
    view: T | undefined,
    operations: WriteOperations<T>
): Rejection<T> | undefined =>
    isDeepEqual(getRolledBackView(lists, view, operations), view)
        ? undefined
        : lists.pendingRollbacks.at(-1)

/** What the listener ends on after `write`, once every rejection is rolled back. */
const getEndView = <T>(
    write: OutstandingWrite<T>,
    operations: WriteOperations<T>
): T | undefined =>
    withoutRejections(
        write.predicted.after,
        write.rejections,
        write,
        operations
    )

/**
 * The view the listener ends on once it has shown every write so far. `current`
 * is what it shows now. While the result differs from `syncState`, an edit that
 * only equals `syncState` is not saved.
 */
export const getExpectedView = <T>(
    { unreportedWrites }: WriteLists<T>,
    current: T | undefined,
    operations: WriteOperations<T>
): T | undefined => {
    const newest = unreportedWrites.at(-1)
    return newest ? getEndView(newest, operations) : current
}

/**
 * What the edits in `local` are measured against for the next write:
 * `syncState`, or `expected` on each path where it differs from `local`. The
 * result also has the transforms that `expected` already carries, because
 * sending an `increment` again applies it twice.
 */
export const getWriteBase = <T extends FirestoreObject>(
    syncState: T,
    expected: T | undefined,
    local: T
): T => {
    if (expected === undefined || expected === syncState) return syncState
    const diff = computeDiff(local, expected)
    return withSharedTransforms(
        applyDiff(syncState, diff as WithFieldValue<DeepPartial<T>>),
        expected,
        local
    )
}

/**
 * Record a write that is about to be submitted from `syncState`. `current` is
 * what the listener shows now, and `expected` is the result of
 * {@link getExpectedView}.
 */
export const trackWrite = <T extends FirestoreObject>(
    lists: WriteLists<T>,
    write: Pick<
        OutstandingWrite<T>,
        'base' | 'payload' | 'replacesDocument' | 'retriedError'
    >,
    syncState: T | undefined,
    current: T | undefined,
    expected: T | undefined,
    operations: WriteOperations<T>
): OutstandingWrite<T> => {
    const isFirst = lists.unreportedWrites.length === 0
    const previous = isFirst ? syncState : expected
    const before = isFirst ? current : expected
    const change = { ...write, previous, latestPrevious: previous }
    let onShown = () => {}
    const whenShown = new Promise<void>((resolve) => {
        onShown = resolve
    })
    const tracked: OutstandingWrite<T> = {
        ...change,
        whenShown,
        onShown,
        reported: false,
        isShowing: false,
        isRejected: false,
        isAccepted: false,
        predicted: { before, after: operations.apply(before, change) },
        rejections: [],
    }
    lists.unreportedWrites.push(tracked)
    lists.outstandingWrites.push(tracked)
    return tracked
}

/** Remove a settled write from `writes` and return the writes made after it. */
export const settleOutstandingWrite = <T>(
    writes: OutstandingWrite<T>[],
    settled: OutstandingWrite<T>
): OutstandingWrite<T>[] => {
    const index = writes.indexOf(settled)
    writes.splice(index, 1)
    return writes.slice(index)
}

/**
 * Run `callback` once Firestore has delivered every snapshot that it raised for
 * the operations queued so far, and before any that it raises later.
 *
 * Firestore runs writes, server events, and rejections one at a time from a
 * single queue. Adding an in-sync listener is an operation of that queue too,
 * and its first event is delivered the same way as a snapshot. The order is
 * therefore a fact and not a guess from elapsed time.
 */
const fence = (firestore: Firestore, callback: () => void): void => {
    try {
        const unsubscribe = onSnapshotsInSync(firestore, () => {
            unsubscribe()
            callback()
        })
    } catch {
        // Firestore was terminated, so it delivers no more snapshots.
    }
}

/**
 * Submit a tracked write between two fences. A snapshot delivered between them
 * was raised by this write and by nothing else. If there is none, the view had
 * the result of this write already, and `onAlreadyShown` runs. `onShown` runs
 * after the second fence in both cases.
 */
export const submitWrite = async <T>(
    firestore: Firestore,
    lists: WriteLists<T>,
    write: OutstandingWrite<T>,
    send: () => Promise<void>,
    onAlreadyShown: () => void,
    onShown: () => void
): Promise<void> => {
    fence(firestore, () => {
        write.isShowing = true
    })
    const result = send()
    fence(firestore, () => {
        const isAlreadyShown = lists.unreportedWrites.includes(write)
        markShown(lists, write)
        if (isAlreadyShown && !write.isRejected) onAlreadyShown()
        onShown()
    })
    await result
}

const markShown = <T>(
    lists: WriteLists<T>,
    write: OutstandingWrite<T>
): void => {
    write.isShowing = false
    write.reported = true
    write.onShown()
    lists.unreportedWrites = lists.unreportedWrites.filter(
        (other) => other !== write
    )
}

/** The write that raised the snapshot being delivered, if it is one of ours. */
export const takeShownWrite = <T>(
    lists: WriteLists<T>
): OutstandingWrite<T> | undefined => {
    const write = lists.unreportedWrites.find((other) => other.isShowing)
    if (write) markShown(lists, write)
    return write
}

/**
 * Our newest write that deletes the document `select` picks and whose result is
 * not known yet: either it deletes the document, or another client did so first.
 */
export const findPendingDelete = <T, D>(
    { unreportedWrites }: WriteLists<T>,
    select: (view: T) => D | undefined
): OutstandingWrite<T> | undefined =>
    [...unreportedWrites].reverse().find((write) => isOwnDelete(write, select))

/**
 * Resolves once Firestore has shown who deleted each document that a write in
 * flight deletes: first its snapshot, and after a rejection its rollback.
 * `undefined` when that is known already.
 */
export const getPendingDeletes = <T>(
    { unreportedWrites, pendingRollbacks }: WriteLists<T>,
    { deletes }: WriteOperations<T>
): Promise<void> | undefined =>
    unreportedWrites.filter(deletes).at(-1)?.whenShown ??
    pendingRollbacks.filter(({ rejected }) => deletes(rejected)).at(-1)
        ?.whenRolledBack

/** Whether the snapshot of `write` is still to come and changes the view. */
export const isWritePending = <T>(
    { unreportedWrites }: WriteLists<T>,
    write: OutstandingWrite<T>
): boolean =>
    unreportedWrites.includes(write) &&
    !isDeepEqual(write.predicted.before, write.predicted.after)

/** Whether a write in flight still changes what the listener shows. */
export const isViewPending = <T>(lists: WriteLists<T>): boolean =>
    lists.unreportedWrites.some((write) => isWritePending(lists, write))

/**
 * Record a rejection on the unreported writes whose snapshot still shows the
 * rejected write: that write itself and the writes submitted after it. Take it
 * out of the state those later writes go back to.
 *
 * Firestore rejects the promise and raises the rollback, if there is one, in the
 * same operation. `onRolledBack` runs after that snapshot was delivered.
 */
export const noteRejection = <T>(
    firestore: Firestore,
    lists: WriteLists<T>,
    { rejected, later, error }: Omit<Rejection<T>, 'whenRolledBack'>,
    { rollBack }: WriteOperations<T>,
    onRolledBack: () => void
): void => {
    const { unreportedWrites } = lists
    let resolve = () => {}
    const whenRolledBack = new Promise<void>((done) => {
        resolve = done
    })
    const rejection = { rejected, later, error, whenRolledBack }
    rejected.isRejected = true
    lists.pendingRollbacks.push(rejection)
    fence(firestore, () => {
        lists.pendingRollbacks = lists.pendingRollbacks.filter(
            (pending) => pending !== rejection
        )
        onRolledBack()
        resolve()
    })
    for (const [index, write] of later.entries()) {
        const between = later.slice(0, index)
        write.previous = rollBack(write.previous, rejected, between, true)
        write.latestPrevious = rollBack(
            write.latestPrevious,
            rejected,
            between,
            true
        )
        // When a later write sends the rejected edit as well, it is a retry.
        const view = write.payload ?? undefined
        if (isDeepEqual(rollBack(view, rejected, [write]), view)) {
            write.retriedError = error
        }
    }
    const index = unreportedWrites.indexOf(rejected)
    for (const write of unreportedWrites.slice(Math.max(index, 0))) {
        write.rejections.push(rejection)
    }
}

/** The `rejections` Firestore rolled back before `next` was submitted. */
const rolledBackBefore = <T>(
    next: OutstandingWrite<T>,
    rejections: ReadonlyArray<Rejection<T>>
): Rejection<T>[] =>
    rejections.filter((rejection) => !next.rejections.includes(rejection))

/**
 * Take over a `snapshot` raised by `shown`, or by something else without it:
 * another client's change or a rollback. Predict the writes whose snapshot is
 * still to come on top of it.
 *
 * `confirmed` is the snapshot without the rejected writes it still shows, and
 * `rejection` is the last of those. `submitted` is what the newest write was to
 * leave behind, which newer edits are measured against, and `expected` is the
 * same on top of this snapshot while that write is still to be shown. A replay
 * takes over the last view again as it is, because the server confirmed it.
 */
export const acceptSnapshot = <T extends FirestoreObject>(
    lists: WriteLists<T>,
    snapshot: T | undefined,
    shown: OutstandingWrite<T> | undefined,
    operations: WriteOperations<T>,
    isReplay = false
): {
    confirmed: T | undefined
    rejection: Rejection<T> | undefined
    submitted: T | undefined
    expected: T | undefined
} => {
    const newest = lists.unreportedWrites.at(-1)
    const last = newest ?? shown
    const submitted = last && getEndView(last, operations)
    let previous = shown
    // A rejected write that is still to be shown is not in this snapshot.
    let rejections: ReadonlyArray<Rejection<T>> = isReplay
        ? []
        : lists.pendingRollbacks.filter(({ rejected }) => rejected.reported)
    const rejection = rejections.at(-1)
    const confirmed = withoutRejections(
        snapshot,
        rejections,
        undefined,
        operations
    )

    let view = snapshot
    for (const write of lists.unreportedWrites) {
        const before = withoutRejections(
            view,
            rolledBackBefore(write, rejections),
            previous,
            operations
        )
        view = operations.apply(before, write)
        write.predicted = { before, after: view }
        write.latestPrevious = withoutRejections(
            before,
            write.rejections.filter(({ rejected }) => rejected !== write),
            previous,
            operations
        )
        previous = write
        rejections = write.rejections
    }
    const expected = newest && getEndView(newest, operations)
    return { confirmed, rejection, submitted, expected }
}

/**
 * Whether our own write deleted a document that is missing from the snapshot it
 * raised. `payload` is the state that write left behind.
 */
export const isOwnDelete = <T, D>(
    shown: OutstandingWrite<T> | undefined,
    select: (view: T) => D | undefined
): boolean =>
    shown !== undefined &&
    (shown.payload === null || select(shown.payload) === undefined)

const applyDocumentWrite = <T extends FirestoreObject>(
    view: T | undefined,
    { base, payload, replacesDocument }: WriteChange<T>
): T | undefined => {
    if (payload === null) return undefined
    if (replacesDocument || base === undefined) return payload
    // A field update never creates a missing document.
    return (
        view &&
        applyDiff(
            view,
            computeDiff(base, payload) as WithFieldValue<DeepPartial<T>>
        )
    )
}

const revertDocumentWrite = <T extends FirestoreObject>(
    view: T | undefined,
    { previous, payload }: WriteChange<T>
): T | undefined => {
    if (payload === null) return view ?? previous
    if (previous === undefined) return undefined
    // No view means the document was deleted after this write. Deletes win.
    return view && revertChange(view, previous, payload)
}

const rollBackDocumentWrite = <T extends FirestoreObject>(
    view: T | undefined,
    rejected: WriteChange<T>,
    later: ReadonlyArray<WriteChange<T>>,
    onlyShown = false,
    repeats: ReadonlyArray<WriteChange<T>> = []
): T | undefined => {
    const { previous, latestPrevious, payload } = rejected
    // The document was gone before this delete, so its rollback shows nothing.
    if (onlyShown && payload === null && !latestPrevious) return view
    if (onlyShown && view && previous && payload) {
        // A later write that set the same value keeps it. Do not apply later
        // writes to `view` again: another client may have changed it since.
        const goBackTo = later.reduce<T | undefined>(
            applyDocumentWrite,
            previous
        )
        if (!goBackTo) return view
        const lost = repeats.reduce((change, repeat) => {
            const repeated = applyDocumentWrite(goBackTo, repeat)
            return repeated
                ? revertChange(change, goBackTo, repeated, true)
                : change
        }, payload)
        return revertChange(view, goBackTo, lost, true)
    }
    return later.reduce(applyDocumentWrite, revertDocumentWrite(view, rejected))
}

/** The operations of a document subscription. */
export const documentOperations = <
    T extends FirestoreObject,
>(): WriteOperations<T> => ({
    deletes: ({ payload }) => payload === null,
    apply: applyDocumentWrite,
    rollBack: rollBackDocumentWrite,
})

/** The operations of a collection subscription: those of each document. */
export const collectionOperations = <
    T extends FirestoreObject,
>(): WriteOperations<Record<string, T>> => {
    const forEachChangedDocument = (
        view: Record<string, T> | undefined,
        write: WriteChange<Record<string, T>>,
        change: (document: T | undefined, id: string) => T | undefined
    ) => {
        const result = { ...view }
        for (const id of changedIds(write)) {
            const document = change(view?.[id], id)
            if (document === undefined) delete result[id]
            else result[id] = document
        }
        return result
    }
    return {
        deletes: ({ base, payload }) =>
            Object.keys(base ?? {}).some((id) => !(id in (payload ?? {}))),
        apply: (view, write) =>
            forEachChangedDocument(view, write, (document, id) =>
                applyDocumentWrite(document, documentWrite(write, id))
            ),
        rollBack: (view, rejected, later, onlyShown, repeats = []) => {
            const pick = (
                writes: ReadonlyArray<WriteChange<Record<string, T>>>,
                id: string
            ) =>
                writes
                    .filter((write) => changedIds(write).includes(id))
                    .map((write) => documentWrite(write, id))
            return forEachChangedDocument(view, rejected, (document, id) =>
                rollBackDocumentWrite(
                    document,
                    documentWrite(rejected, id),
                    pick(later, id),
                    onlyShown,
                    pick(repeats, id)
                )
            )
        },
    }
}

const changedIds = <T extends FirestoreObject>({
    base,
    payload,
}: WriteChange<Record<string, T>>): string[] =>
    Object.keys(computeDiff(base ?? {}, payload ?? {}))

const documentWrite = <T extends FirestoreObject>(
    write: WriteChange<Record<string, T>>,
    id: string
): WriteChange<T> => ({
    replacesDocument: write.replacesDocument,
    base: write.base?.[id],
    previous: write.previous?.[id],
    latestPrevious: write.latestPrevious?.[id],
    payload: write.payload?.[id] ?? null,
})
