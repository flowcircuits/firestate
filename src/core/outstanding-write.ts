import type { WithFieldValue } from 'firebase/firestore'
import type { DeepPartial, FirestoreObject } from '../types'
import {
    applyDiff,
    canChangeNothing,
    computeDiff,
    isDeepEqual,
    isDiffEmpty,
    mergeDiffs,
    revertChange,
    sharesPath,
    showsChange,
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
 * come first, so the record also keeps what is needed to recognize a late
 * snapshot.
 */
export interface OutstandingWrite<T> extends WriteChange<T> {
    /** Whether a snapshot has shown this write. */
    reported: boolean
    /**
     * Whether every snapshot raised before this write has been delivered.
     * Firestore delivers each with a zero timeout, so a zero timeout set when
     * this write is submitted runs after those and before its own snapshot.
     */
    isNextToShow: boolean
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
    /** The earlier write error this write retries, if any. */
    retriedError: Error | undefined
}

export interface Rejection<T> {
    rejected: OutstandingWrite<T>
    /** The unsettled writes submitted after it, oldest first. */
    later: OutstandingWrite<T>[]
    error: Error
}

/** The writes of one subscription, oldest first. */
interface WriteLists<T> {
    /** Writes whose promise has not settled. */
    outstandingWrites: OutstandingWrite<T>[]
    /** Writes whose snapshot is still to come. */
    unreportedWrites: OutstandingWrite<T>[]
    /**
     * Rejections whose rollback snapshot is still to come. Until then every
     * snapshot still shows the rejected write, another client's change too.
     */
    pendingRollbacks: Rejection<T>[]
}

/** How a document or a collection view changes with a write. */
interface WriteOperations<T> {
    /** The view the listener shows once `write` is applied to `view`. */
    apply: (view: T | undefined, write: WriteChange<T>) => T | undefined
    /**
     * The view the listener shows after Firestore rolls back `rejected`: undo
     * that write, then put back each `later` write. With `onlyShown`, change
     * only the paths where `view` still shows the rejected value and no later
     * write set it as well.
     */
    rollBack: (
        view: T | undefined,
        rejected: WriteChange<T>,
        later: ReadonlyArray<WriteChange<T>>,
        onlyShown?: boolean
    ) => T | undefined
}

/**
 * Take `rejections` out of `view`, which shows the writes up to `last`, or
 * without `last` the writes a snapshot has shown.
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
            true
        )
    }, view)
}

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
    return newest
        ? withoutRejections(
              newest.predicted.after,
              newest.rejections,
              newest,
              operations
          )
        : current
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
 * Record a write that is about to be submitted from `syncState`. `expected` is
 * the result of {@link getExpectedView}.
 */
export const trackWrite = <T extends FirestoreObject>(
    lists: WriteLists<T>,
    write: Pick<
        OutstandingWrite<T>,
        'payload' | 'replacesDocument' | 'retriedError'
    >,
    syncState: T | undefined,
    expected: T | undefined,
    operations: WriteOperations<T>
): OutstandingWrite<T> => {
    const base =
        syncState && write.payload
            ? expected && getWriteBase(syncState, expected, write.payload)
            : syncState
    const previous = lists.unreportedWrites.length > 0 ? expected : syncState
    const change = { ...write, base, previous }
    const tracked: OutstandingWrite<T> = {
        ...change,
        reported: false,
        isNextToShow: false,
        predicted: {
            before: expected,
            after: operations.apply(expected, change),
        },
        rejections: [],
    }
    setTimeout(() => {
        tracked.isNextToShow = true
    }, 0)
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
 * Stop waiting for the snapshot of a settled write, then call `onExpired`.
 * Firestore schedules the snapshot of a write with a zero timeout before the
 * write settles, so a later zero timeout runs after its delivery. A write that
 * is still unreported then changed nothing the listener can see.
 */
export const expireUnreportedWrite = <T>(
    lists: WriteLists<T>,
    settled: OutstandingWrite<T>,
    onExpired: () => void
): void => {
    if (!lists.unreportedWrites.includes(settled)) return
    setTimeout(() => {
        const index = lists.unreportedWrites.indexOf(settled)
        if (index === -1) return
        lists.unreportedWrites.splice(index, 1)
        onExpired()
    }, 0)
}

/**
 * Record a rejection on the unreported writes whose snapshot still shows the
 * rejected write: that write itself and the writes submitted after it. Take it
 * out of the state those later writes go back to.
 */
export const noteRejection = <T>(
    lists: WriteLists<T>,
    rejection: Rejection<T>,
    { rollBack }: WriteOperations<T>
): void => {
    const { unreportedWrites } = lists
    lists.pendingRollbacks.push(rejection)
    afterRollback(() => {
        lists.pendingRollbacks = lists.pendingRollbacks.filter(
            (pending) => pending !== rejection
        )
    })
    const { rejected, later } = rejection
    for (const [index, write] of later.entries()) {
        const between = later.slice(0, index)
        write.previous = rollBack(write.previous, rejected, between, true)
    }
    const index = unreportedWrites.indexOf(rejection.rejected)
    for (const write of unreportedWrites.slice(Math.max(index, 0))) {
        write.rejections.push(rejection)
    }
}

/**
 * Run `callback` once Firestore has delivered the rollback snapshot of a write
 * it just rejected, if there is one. Firestore schedules that snapshot with a
 * zero timeout right after it rejects the promise, so wait two.
 */
export const afterRollback = (callback: () => void): void => {
    setTimeout(() => setTimeout(callback, 0), 0)
}

/** The `rejections` Firestore rolled back before `next` was submitted. */
const rolledBackBefore = <T>(
    next: OutstandingWrite<T>,
    rejections: ReadonlyArray<Rejection<T>>
): Rejection<T>[] =>
    rejections.filter((rejection) => !next.rejections.includes(rejection))

/** The server accepted `write`, so every rejection before it is rolled back. */
export const dropPassedRollbacks = <T>(
    lists: WriteLists<T>,
    write: OutstandingWrite<T>
): void => {
    lists.pendingRollbacks = lists.pendingRollbacks.filter((rejection) =>
        rejection.later.includes(write)
    )
}

const showsPayload = <T extends FirestoreObject>(
    snapshot: T,
    { base, payload }: WriteChange<T>
): boolean => {
    const before: FirestoreObject = base ?? {}
    return (
        payload !== null &&
        showsChange(
            snapshot,
            before,
            computeDiff<FirestoreObject>(before, payload)
        )
    )
}

/**
 * How many of the `unreported` writes `snapshot` shows. Snapshots arrive in
 * submission order, so a snapshot that does not show the first write shows none
 * of them. It can show several, because a write that changes nothing raises no
 * snapshot of its own.
 *
 * Whether a transform changed anything is unknown. One that the snapshot does
 * not show is passed over only when a later write is visible on other paths.
 */
const countShownWrites = <T extends FirestoreObject>(
    unreported: ReadonlyArray<OutstandingWrite<T>>,
    snapshot: T | undefined
): number => {
    let count = 0
    // Every path the writes so far changed, with its latest value.
    let total: Record<string, unknown> = {}
    let passedOver: Record<string, unknown> = {}

    for (const [index, write] of unreported.entries()) {
        const { before = {}, after } = write.predicted
        const previous = unreported[index - 1]
        // After a rollback in between, no snapshot shows both writes.
        if (previous && rolledBackBefore(write, previous.rejections).length) {
            break
        }

        if (snapshot === undefined || after === undefined) {
            // Only a delete shows a missing document.
            if (snapshot !== after || !isDiffEmpty(passedOver)) break
            count = index + 1
            continue
        }

        const added = computeDiff<FirestoreObject>(before, after)
        total = mergeDiffs(total, added)
        if (isDiffEmpty(added)) {
            // After a transform in doubt, this says nothing.
            if (!isDiffEmpty(passedOver)) continue
            if (count === 0 && !showsPayload(snapshot, write)) break
            count = index + 1
        } else if (
            showsChange(snapshot, before, added) &&
            showsChange(snapshot, before, total)
        ) {
            if (sharesPath(passedOver, added)) break
            count = index + 1
            passedOver = {}
        } else if (canChangeNothing(added)) {
            passedOver = mergeDiffs(passedOver, added)
        } else {
            break
        }
    }
    return count
}

/**
 * Match `snapshot` with the unreported write that raised it.
 *
 * Remove the writes the snapshot shows and predict the others on top of it.
 * `isBehind` is whether one of those others still changes the view. A snapshot
 * that shows none of them is another client's change or a rollback. A write that
 * raises no snapshot leaves the list in `expireUnreportedWrite`.
 *
 * `shown` are the writes it shows. When one of them deleted a document, its
 * absence is our own delete and not another client's. See `isDeletedBy`.
 *
 * `confirmed` is the snapshot without the rejected writes it still shows, and
 * `rejection` is the last of those.
 */
export const matchSnapshot = <T extends FirestoreObject>(
    lists: WriteLists<T>,
    snapshot: T | undefined,
    operations: WriteOperations<T>
): {
    isBehind: boolean
    shown: OutstandingWrite<T>[]
    confirmed: T | undefined
    rejection: Rejection<T> | undefined
} => {
    const { unreportedWrites: unreported } = lists
    const shown = unreported.splice(0, countShownWrites(unreported, snapshot))
    for (const write of shown) write.reported = true

    let previous = shown.at(-1)
    if (previous) lists.pendingRollbacks = [...previous.rejections]
    let rejections: ReadonlyArray<Rejection<T>> = lists.pendingRollbacks
    const rejection = rejections.at(-1)
    const confirmed = withoutRejections(
        snapshot,
        rejections,
        previous,
        operations
    )
    // A snapshot that shows no rejected value came after the rollback.
    if (isDeepEqual(confirmed, snapshot)) lists.pendingRollbacks = []

    let view = snapshot
    for (const write of unreported) {
        const before = withoutRejections(
            view,
            rolledBackBefore(write, rejections),
            previous,
            operations
        )
        view = operations.apply(before, write)
        write.predicted = { before, after: view }
        previous = write
        rejections = write.rejections
    }
    const isBehind = unreported.some(
        ({ predicted }) => !isDeepEqual(predicted.before, predicted.after)
    )
    return { isBehind, shown, confirmed, rejection }
}

/**
 * Whether one of `writes` deleted the document that `select` picks. `previous`
 * also has it when the rejection of an older delete left this one to do it. A
 * snapshot from before the write is another client's delete of that document.
 */
export const isDeletedBy = <T, D>(
    writes: ReadonlyArray<OutstandingWrite<T>>,
    select: (view: T) => D | undefined
): boolean => {
    const has = (view: T | undefined) =>
        view !== undefined && select(view) !== undefined
    return writes.some(
        ({ predicted, previous, isNextToShow }) =>
            isNextToShow &&
            !has(predicted.after) &&
            (has(predicted.before) || has(previous))
    )
}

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
    if (previous === undefined) return undefined
    if (payload === null) return view ?? previous
    // No view means the document was deleted after this write. Deletes win.
    return view && revertChange(view, previous, payload)
}

const rollBackDocumentWrite = <T extends FirestoreObject>(
    view: T | undefined,
    rejected: WriteChange<T>,
    later: ReadonlyArray<WriteChange<T>>,
    onlyShown = false
): T | undefined => {
    const { previous, payload } = rejected
    if (onlyShown && view && previous && payload) {
        // A later write that set the same value keeps it. Do not apply later
        // writes to `view` again: another client may have changed it since.
        const goBackTo = later.reduce<T | undefined>(
            applyDocumentWrite,
            previous
        )
        return goBackTo ? revertChange(view, goBackTo, payload, true) : view
    }
    return later.reduce(applyDocumentWrite, revertDocumentWrite(view, rejected))
}

/** The operations of a document subscription. */
export const documentOperations = <
    T extends FirestoreObject,
>(): WriteOperations<T> => ({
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
        apply: (view, write) =>
            forEachChangedDocument(view, write, (document, id) =>
                applyDocumentWrite(document, documentWrite(write, id))
            ),
        rollBack: (view, rejected, later, onlyShown) =>
            forEachChangedDocument(view, rejected, (document, id) =>
                rollBackDocumentWrite(
                    document,
                    documentWrite(rejected, id),
                    later
                        .filter((write) => changedIds(write).includes(id))
                        .map((write) => documentWrite(write, id)),
                    onlyShown
                )
            ),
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
    payload: write.payload?.[id] ?? null,
})
