import type { WithFieldValue } from 'firebase/firestore'
import type { DeepPartial, FirestoreObject } from '../types'
import { applyDiff, computeDiff, revertChange } from '../utils/diff'

/**
 * One write handed to Firestore whose promise has not settled. For a
 * collection, `T` is the whole `Record` of documents.
 *
 * Firestore shows a write to the listener before the server accepts it, so
 * `syncState` can hold data that the server later rejects. This record keeps
 * what is needed to take that data back out.
 */
export interface OutstandingWrite<T> {
    /** `syncState` at submission; `undefined` is a missing document. */
    base: T | undefined
    /** The submitted local state; `null` is a delete. */
    payload: T | null
    /** Whether the write is a `setDoc` of the whole document. */
    replacesDocument: boolean
    /** Whether a snapshot arrived after submission. */
    reported: boolean
    /** The earlier write error this write retries, if any. */
    retriedError: Error | undefined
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

const applyWrite = <T extends FirestoreObject>(
    view: T | undefined,
    { base, payload, replacesDocument }: OutstandingWrite<T>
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

const revertWrite = <T extends FirestoreObject>(
    view: T | undefined,
    { base, payload }: OutstandingWrite<T>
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
    later
        .filter((write) => write.reported)
        .reduce(applyWrite, revertWrite(view, rejected))

/** {@link withoutDocumentWrite} for each document of a rejected batch. */
export const withoutCollectionWrite = <T extends FirestoreObject>(
    view: Record<string, T>,
    rejected: OutstandingWrite<Record<string, T>>,
    later: ReadonlyArray<OutstandingWrite<Record<string, T>>>
): Record<string, T> => {
    const result = { ...view }
    for (const id of changedIds(rejected)) {
        const document = withoutDocumentWrite(
            view[id],
            documentWrite(rejected, id),
            later
                .filter((write) => changedIds(write).includes(id))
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
}: OutstandingWrite<Record<string, T>>): string[] =>
    Object.keys(computeDiff(base ?? {}, payload ?? {}))

const documentWrite = <T extends FirestoreObject>(
    write: OutstandingWrite<Record<string, T>>,
    id: string
): OutstandingWrite<T> => ({
    ...write,
    base: write.base?.[id],
    payload: write.payload?.[id] ?? null,
})
