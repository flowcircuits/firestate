import { FieldValue } from 'firebase/firestore'

/** Whether `target` holds `key` itself, not through its prototype. */
export const hasOwnKey = (target: object, key: PropertyKey): boolean =>
    Object.prototype.hasOwnProperty.call(target, key)

/** Whether `path` is a dense array of at least `minLength` non-empty strings. */
const isFieldPath = (path: unknown, minLength: number): boolean => {
    if (!Array.isArray(path) || path.length < minLength) return false
    // A for loop, not `every`, so a hole in a sparse array is checked too.
    for (let i = 0; i < path.length; i++) {
        if (!hasOwnKey(path, i)) return false
        const segment: unknown = path[i]
        if (typeof segment !== 'string' || segment === '') return false
    }
    return true
}

/**
 * Throw unless `replaceAt`'s arguments are well formed: `path` is a dense array
 * of at least `minLength` non-empty strings, and `value` is a complete value,
 * not `undefined` and not a `FieldValue` sentinel. A map in `value` may still
 * hold sentinels. Malformed arguments are programming errors; without this
 * check the call would do nothing, or Firestore would reject it only later,
 * when the sync writes.
 */
export function assertReplaceAtArgs(
    path: unknown,
    minLength: number,
    value: unknown
): asserts path is readonly string[] {
    if (!isFieldPath(path, minLength)) {
        throw new TypeError(
            `[firestate] replaceAt() needs a path of at least ${minLength} non-empty string segment${minLength === 1 ? '' : 's'}` +
                `${minLength > 1 ? ' (the document id, then the field)' : ''}, got ${JSON.stringify(path)}.`
        )
    }
    if (value === undefined || value instanceof FieldValue) {
        throw new TypeError(
            `[firestate] replaceAt() needs a complete value at ${JSON.stringify(path)}, not ` +
                `${value === undefined ? 'undefined' : 'a FieldValue sentinel'}. ` +
                `Use update() to delete a field or write a sentinel.`
        )
    }
}
