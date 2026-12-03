import { deleteField, FieldValue, Timestamp } from 'firebase/firestore'

const DELETE_FIELD = deleteField()

const isMap = (value: unknown): value is Record<string, unknown> =>
    value !== null &&
    typeof value === 'object' &&
    Object.getPrototypeOf(value) === Object.prototype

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
    if (isMap(value)) return Object.values(value).every(storedAsWritten)
    // Any other object counts only as a Firestore value that equals itself.
    return (
        'isEqual' in value &&
        typeof value.isEqual === 'function' &&
        value.isEqual(value) === true
    )
}

/**
 * Whether writing `diff` over `baseline` certainly changes the stored data.
 * Plain values count, and so does `deleteField()` for a field that exists in
 * `baseline` through plain maps. A FieldValue transform (`arrayUnion`,
 * `arrayRemove`, `increment`, `serverTimestamp`) does not: some leave the
 * value as it is, and Firestore then raises no listener event for the write.
 * Nor does a value that holds `undefined`, `NaN`, a `Date`, or a `Timestamp`
 * finer than a microsecond.
 */
export const diffCertainlyChangesData = (
    diff: Record<string, unknown>,
    baseline: unknown
): boolean =>
    Object.entries(diff).some(([key, value]) => {
        const exists = isMap(baseline) && Object.hasOwn(baseline, key)
        if (value instanceof FieldValue) {
            return exists && DELETE_FIELD.isEqual(value)
        }
        if (isMap(value) && Object.keys(value).length > 0) {
            return diffCertainlyChangesData(
                value,
                exists ? baseline[key] : undefined
            )
        }
        return storedAsWritten(value)
    })
