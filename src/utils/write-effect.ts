import { deleteField, FieldValue, Timestamp } from 'firebase/firestore'
import { flattenDiffToFieldPaths } from './diff'

const DELETE_FIELD = deleteField()

// A value can leave the stored data as it is even when a diff reports it:
// Firestore ignores `undefined` (or stores it as null in an array), a diff
// reports `NaN` (or a vector that holds it) as changed even when it is not,
// Firestore truncates a Timestamp finer than a microsecond, and the SDK
// converts other objects, such as a Date (stored as a Timestamp). Arrays and
// the maps in them are written whole, so check their contents too.
const storedAsWritten = (value: unknown): boolean => {
    if (value === undefined || Number.isNaN(value)) return false
    if (value instanceof Timestamp) return value.nanoseconds % 1000 === 0
    // Array.from visits holes, which Firestore stores as null.
    if (Array.isArray(value)) return Array.from(value).every(storedAsWritten)
    if (value === null || typeof value !== 'object') return true
    if (Object.getPrototypeOf(value) === Object.prototype) {
        return Object.values(value).every(storedAsWritten)
    }
    // Any other object counts only as a Firestore value that equals itself.
    return (
        'isEqual' in value &&
        typeof value.isEqual === 'function' &&
        value.isEqual(value) === true
    )
}

/**
 * Whether writing `diff` certainly changes the stored data. Plain values and
 * `deleteField()` count. A FieldValue transform (`arrayUnion`, `arrayRemove`,
 * `increment`, `serverTimestamp`) does not: some leave the value as it is,
 * and Firestore then raises no listener event for the write. Nor does a value
 * that holds `undefined`, `NaN`, a `Date`, or a `Timestamp` finer than a
 * microsecond.
 */
export const diffCertainlyChangesData = (
    diff: Record<string, unknown>
): boolean =>
    flattenDiffToFieldPaths(diff).some(({ value }) =>
        value instanceof FieldValue
            ? DELETE_FIELD.isEqual(value)
            : storedAsWritten(value)
    )
