import { deleteField, type WithFieldValue } from 'firebase/firestore'
import type { DeepPartial, FirestoreObject } from '../types'
import { applyDiff, computeDiff, replaceEqualDeep } from '../utils/diff'

/** Collection IDs are dictionary keys, not document field paths. Keep this
 * boundary separate from the recursive document helpers (including their
 * plain-object handling). fromEntries defines __proto__ as an own data key.
 */
export const ownDocument = <T>(
    record: Record<string, T> | undefined,
    id: string
): T | undefined =>
    record && Object.hasOwn(record, id) ? record[id] : undefined

export const computeCollectionDiff = <T extends FirestoreObject>(
    from: Record<string, T>,
    to: Record<string, T>
): WithFieldValue<DeepPartial<Record<string, T>>> => {
    const entries: [string, unknown][] = []
    for (const [id, data] of Object.entries(to)) {
        const diff = computeDiff(ownDocument(from, id) ?? {}, data)
        if (Object.keys(diff).length) entries.push([id, diff])
    }
    for (const id of Object.keys(from)) {
        if (!Object.hasOwn(to, id)) entries.push([id, deleteField()])
    }
    return Object.fromEntries(entries) as WithFieldValue<
        DeepPartial<Record<string, T>>
    >
}

export const applyCollectionDiff = <T extends FirestoreObject>(
    state: Record<string, T>,
    diff: WithFieldValue<DeepPartial<Record<string, T>>>
): Record<string, T> => {
    let result = state
    for (const [id, change] of Object.entries(diff)) {
        // A fixed envelope key lets the document helper handle deleteField,
        // cloning and structural sharing without ever interpreting an ID.
        const current = ownDocument(state, id)
        const next = applyDiff(
            current === undefined ? {} : { document: current },
            { document: change } as WithFieldValue<DeepPartial<FirestoreObject>>
        )
        if (!Object.hasOwn(next, 'document')) {
            if (Object.hasOwn(state, id)) {
                if (result === state) result = { ...state }
                delete result[id]
            }
        } else if (!Object.hasOwn(state, id) || next.document !== current) {
            if (result === state) result = { ...state }
            Object.defineProperty(result, id, {
                value: next.document,
                enumerable: true,
                configurable: true,
                writable: true,
            })
        }
    }
    return result
}

export const replaceEqualCollection = <T extends FirestoreObject>(
    prev: Record<string, T> | undefined,
    next: Record<string, T>
): Record<string, T> => {
    let equal =
        prev !== undefined &&
        Object.keys(prev).length === Object.keys(next).length
    const result = Object.fromEntries(
        Object.entries(next).map(([id, data]) => {
            const previous = ownDocument(prev, id)
            const shared = replaceEqualDeep(previous, data)
            if (!prev || !Object.hasOwn(prev, id) || shared !== previous)
                equal = false
            return [id, shared]
        })
    )
    return equal ? prev! : result
}

/** Compare the ID layer with own-key semantics; delegate only document values. */
export const collectionEqual = <T>(
    a: Record<string, T>,
    b: Record<string, T>,
    equal: (a: unknown, b: unknown) => boolean
): boolean =>
    a === b ||
    (Object.keys(a).length === Object.keys(b).length &&
        Object.entries(a).every(
            ([id, data]) => Object.hasOwn(b, id) && equal(data, b[id])
        ))
