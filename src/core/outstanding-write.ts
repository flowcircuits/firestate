import type { WithFieldValue } from 'firebase/firestore'
import type { DeepPartial, FirestoreObject } from '../types'
import {
    applyDiff,
    computeDiff,
    isDiffEmpty,
    mergeDiffs,
    omitSentTransforms,
    revertChange,
    showsChange,
} from '../utils/diff'

/** A write sends the change from `base` to `payload`. */
interface WriteChange<T> {
    /** The state it was measured against; `undefined` is a missing document. */
    base: T | undefined
    /** The submitted local state; `null` is a delete. */
    payload: T | null
    /** Whether the write is a `setDoc` of the whole document. */
    replacesDocument: boolean
}

/**
 * One write handed to Firestore whose promise has not settled. For a
 * collection, `T` is the whole `Record` of documents.
 *
 * Firestore shows a write to the listener before the server accepts it, so
 * `syncState` can hold data that the server later rejects. This record keeps
 * what is needed to take that data back out.
 */
export interface OutstandingWrite<T> extends WriteChange<T> {
    /** Whether a snapshot has shown this write. */
    reported: boolean
    /**
     * What the listener shows before and after this write (`undefined` is a
     * missing document). Unlike `base` and `payload`, this includes the older
     * writes the listener has not shown yet, and follows their snapshots.
     */
    predicted: { before: T | undefined; after: T | undefined }
    /**
     * Whether the last snapshot showed an older write but not this one. The
     * snapshot of this write is then still to come, so `syncState` is behind
     * and an edit equal to it is not saved.
     */
    isAwaited: boolean
    /** The earlier write error this write retries, if any. */
    retriedError: Error | undefined
}

type Replay<T extends FirestoreObject> = (
    view: T | undefined,
    write: WriteChange<T>
) => T | undefined

/** The writes of one subscription, oldest first. */
interface WriteLists<T> {
    /** Writes whose promise has not settled. */
    outstandingWrites: OutstandingWrite<T>[]
    /**
     * Writes no snapshot has shown yet. A write can settle before its snapshot
     * is delivered.
     */
    unreportedWrites: OutstandingWrite<T>[]
}

/**
 * The newest write, when the last snapshot showed only an older one. Its own
 * snapshot will replace `syncState`, so edits also count against it.
 */
export const getAwaitedWrite = <T>({
    unreportedWrites,
}: WriteLists<T>): OutstandingWrite<T> | undefined => {
    const newest = unreportedWrites.at(-1)
    return newest?.isAwaited ? newest : undefined
}

/**
 * Extend `edits`, measured against `syncState`, with the edits made after the
 * `awaited` write. Leave out the transforms that write already carries: sending
 * an `increment` again would apply it twice.
 */
export const withEditsSinceAwaited = <T extends FirestoreObject>(
    edits: WithFieldValue<DeepPartial<T>>,
    local: T,
    awaited: OutstandingWrite<T> | undefined
): WithFieldValue<DeepPartial<T>> => {
    const view = awaited?.predicted.after
    if (view === undefined) return edits
    const unsent = omitSentTransforms(edits as Record<string, unknown>, view)
    return mergeDiffs<T>(
        unsent as WithFieldValue<DeepPartial<T>>,
        computeDiff(view, local)
    )
}

/** Record a write that is about to be submitted from `syncState`. */
export const trackWrite = <T extends FirestoreObject>(
    lists: WriteLists<T>,
    write: Pick<
        OutstandingWrite<T>,
        'payload' | 'replacesDocument' | 'retriedError'
    >,
    syncState: T | undefined,
    replay: Replay<T>
): OutstandingWrite<T> => {
    const awaited = getAwaitedWrite(lists)
    // The snapshot of a settled write has been delivered, if it had one.
    lists.unreportedWrites = lists.unreportedWrites.filter(
        (older) => older === awaited || lists.outstandingWrites.includes(older)
    )
    const newest = lists.unreportedWrites.at(-1)
    const before = newest ? newest.predicted.after : syncState
    const base = awaited ? before : syncState
    const tracked: OutstandingWrite<T> = {
        ...write,
        base,
        reported: false,
        predicted: { before, after: replay(before, { ...write, base }) },
        isAwaited: awaited !== undefined,
    }
    lists.unreportedWrites.push(tracked)
    lists.outstandingWrites.push(tracked)
    return tracked
}

/**
 * The index of the write that raised `snapshot`, or -1 when no write matches.
 * Snapshots arrive in submission order, so this is the first write the snapshot
 * shows. One snapshot can also show the writes right after it.
 */
const findReportedWrite = <T extends FirestoreObject>(
    unreported: ReadonlyArray<OutstandingWrite<T>>,
    snapshot: T
): number => {
    let found = -1
    // Every path the writes so far changed, with its latest value.
    let total: Record<string, unknown> = {}

    for (const [index, { predicted }] of unreported.entries()) {
        const before: FirestoreObject = predicted.before ?? {}
        let isShown = false
        if (predicted.after === undefined) {
            total = {}
        } else {
            const added = computeDiff<FirestoreObject>(before, predicted.after)
            total = mergeDiffs(total, added)
            // A write that adds nothing raises no snapshot of its own.
            isShown = isDiffEmpty(added)
                ? found !== -1
                : showsChange(snapshot, before, added) &&
                  showsChange(snapshot, before, total)
        }
        if (isShown) found = index
        else if (found !== -1) break
    }
    return found
}

/**
 * Handle a snapshot that shows one of the `unreported` writes (oldest first)
 * but not the newest one: it was queued before the newest write was made.
 * Remove the writes it shows, predict the others on top of it, and return
 * `true`. For any other snapshot, change nothing and return `false`.
 */
export const absorbOlderEcho = <T extends FirestoreObject>(
    unreported: OutstandingWrite<T>[],
    snapshot: T,
    replay: Replay<T>
): boolean => {
    if (unreported.length < 2) return false
    const index = findReportedWrite(unreported, snapshot)
    if (index === -1 || index === unreported.length - 1) return false

    for (const write of unreported.splice(0, index + 1)) write.reported = true
    let before: T | undefined = snapshot
    for (const write of unreported) {
        const after = replay(before, write)
        write.predicted = { before, after }
        write.isAwaited = true
        before = after
    }
    return true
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

/** The document the listener shows once `write` is applied to `view`. */
export const applyDocumentWrite = <T extends FirestoreObject>(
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

/** {@link applyDocumentWrite} for each document of a batch. */
export const applyCollectionWrite = <T extends FirestoreObject>(
    view: Record<string, T> | undefined,
    write: WriteChange<Record<string, T>>
): Record<string, T> => {
    const result = { ...view }
    for (const id of changedIds(write)) {
        const document = applyDocumentWrite(
            view?.[id],
            documentWrite(write, id)
        )
        if (document === undefined) delete result[id]
        else result[id] = document
    }
    return result
}

const revertWrite = <T extends FirestoreObject>(
    view: T | undefined,
    { base, payload }: WriteChange<T>
): T | undefined => {
    if (base === undefined) return undefined
    if (payload === null) return view ?? base
    // No view means the document was deleted after this write. Deletes win.
    return view && revertChange(view, base, payload)
}

/**
 * Predict the document the listener shows after Firestore rolls back
 * `rejected`: undo that write, then put back each `later` write the listener
 * already reported.
 */
export const withoutDocumentWrite = <T extends FirestoreObject>(
    view: T | undefined,
    rejected: OutstandingWrite<T>,
    later: ReadonlyArray<OutstandingWrite<T>>
): T | undefined =>
    withoutChange(
        view,
        rejected,
        later.filter((write) => write.reported)
    )

const withoutChange = <T extends FirestoreObject>(
    view: T | undefined,
    rejected: WriteChange<T>,
    later: ReadonlyArray<WriteChange<T>>
): T | undefined =>
    later.reduce(applyDocumentWrite, revertWrite(view, rejected))

/** {@link withoutDocumentWrite} for each document of a rejected batch. */
export const withoutCollectionWrite = <T extends FirestoreObject>(
    view: Record<string, T>,
    rejected: OutstandingWrite<Record<string, T>>,
    later: ReadonlyArray<OutstandingWrite<Record<string, T>>>
): Record<string, T> => {
    const result = { ...view }
    for (const id of changedIds(rejected)) {
        const document = withoutChange(
            view[id],
            documentWrite(rejected, id),
            later
                .filter(
                    (write) => write.reported && changedIds(write).includes(id)
                )
                .map((write) => documentWrite(write, id))
        )
        if (document === undefined) delete result[id]
        else result[id] = document
    }
    return result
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
