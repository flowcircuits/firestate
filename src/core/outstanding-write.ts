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

/** A write changes `base` to `payload`. */
interface WriteChange<T> {
    /** The state a rejection goes back to; `undefined` is a missing document. */
    base: T | undefined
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

interface Rejection<T> {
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
}

/** How a document or a collection view changes with a write. */
interface WriteOperations<T> {
    /** The view the listener shows once `write` is applied to `view`. */
    apply: (view: T | undefined, write: WriteChange<T>) => T | undefined
    /**
     * The view the listener shows after Firestore rolls back `rejected`: undo
     * that write, then put back each `later` write. With `onlyShown`, leave each
     * path alone where `view` does not show the rejected value.
     */
    rollBack: (
        view: T | undefined,
        rejected: WriteChange<T>,
        later: ReadonlyArray<WriteChange<T>>,
        onlyShown?: boolean
    ) => T | undefined
}

/**
 * Take the writes rejected before the snapshot of `write` was delivered out of
 * `view`, which shows that write.
 */
export const withoutRejections = <T>(
    view: T | undefined,
    write: OutstandingWrite<T>,
    { rollBack }: WriteOperations<T>,
    rejections = write.rejections
): T | undefined => {
    const rejected = new Set(rejections.map((rejection) => rejection.rejected))
    return rejections.reduceRight<T | undefined>(
        (current, rejection) =>
            rollBack(
                current,
                rejection.rejected,
                rejection.later
                    .slice(0, rejection.later.indexOf(write) + 1)
                    .filter((later) => !rejected.has(later)),
                true
            ),
        view
    )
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
        ? withoutRejections(newest.predicted.after, newest, operations)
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
    const tracked: OutstandingWrite<T> = {
        ...write,
        base,
        reported: false,
        predicted: {
            before: expected,
            after: operations.apply(expected, { ...write, base }),
        },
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
 * rejected write: that write itself and the writes submitted after it.
 */
export const noteRejection = <T>(
    { unreportedWrites }: WriteLists<T>,
    rejection: Rejection<T>
): void => {
    const index = unreportedWrites.indexOf(rejection.rejected)
    for (const write of unreportedWrites.slice(Math.max(index, 0))) {
        write.rejections.push(rejection)
    }
}

/** The rejections Firestore rolled back before `next` was submitted. */
const rejectionsBetween = <T>(
    write: OutstandingWrite<T>,
    next: OutstandingWrite<T>
): Rejection<T>[] =>
    write.rejections.filter((rejection) => !next.rejections.includes(rejection))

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
    snapshot: T
): number => {
    let count = 0
    // Every path the writes so far changed, with its latest value.
    let total: Record<string, unknown> = {}
    let passedOver: Record<string, unknown> = {}

    for (const [index, write] of unreported.entries()) {
        const { before = {}, after } = write.predicted
        if (after === undefined) break
        const previous = unreported[index - 1]
        // After a rollback in between, no snapshot shows both writes.
        if (previous && rejectionsBetween(previous, write).length > 0) break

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
 */
export const matchSnapshot = <T extends FirestoreObject>(
    { unreportedWrites: unreported }: WriteLists<T>,
    snapshot: T,
    operations: WriteOperations<T>
): { isBehind: boolean; shown: OutstandingWrite<T> | undefined } => {
    const shownWrites = unreported.splice(
        0,
        countShownWrites(unreported, snapshot)
    )
    for (const write of shownWrites) write.reported = true
    const shown = shownWrites.at(-1)

    let view: T | undefined = snapshot
    let previous = shown
    for (const write of unreported) {
        const before = previous
            ? withoutRejections(
                  view,
                  previous,
                  operations,
                  rejectionsBetween(previous, write)
              )
            : view
        view = operations.apply(before, write)
        write.predicted = { before, after: view }
        previous = write
    }
    const isBehind = unreported.some(
        ({ predicted }) => !isDeepEqual(predicted.before, predicted.after)
    )
    return { isBehind, shown }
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
    { base, payload }: WriteChange<T>,
    onlyShown: boolean
): T | undefined => {
    if (base === undefined) return undefined
    if (payload === null) return view ?? base
    // No view means the document was deleted after this write. Deletes win.
    return view && revertChange(view, base, payload, onlyShown)
}

const rollBackDocumentWrite = <T extends FirestoreObject>(
    view: T | undefined,
    rejected: WriteChange<T>,
    later: ReadonlyArray<WriteChange<T>>,
    onlyShown = false
): T | undefined =>
    later.reduce(
        applyDocumentWrite,
        revertDocumentWrite(view, rejected, onlyShown)
    )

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
    payload: write.payload?.[id] ?? null,
})
