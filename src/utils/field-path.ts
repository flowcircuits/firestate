/**
 * Throw unless `path` is an array of at least `minLength` non-empty strings.
 * `replaceAt` uses it: a malformed path is a programming error, and Firestore
 * rejects an empty field name only later, when the sync writes.
 */
export function assertFieldPath(
    path: unknown,
    minLength: number
): asserts path is readonly string[] {
    if (
        !Array.isArray(path) ||
        path.length < minLength ||
        !path.every((segment) => typeof segment === 'string' && segment !== '')
    ) {
        throw new TypeError(
            `[firestate] replaceAt() needs a path of at least ${minLength} non-empty string segment${minLength === 1 ? '' : 's'}` +
                `${minLength > 1 ? ' (the document id, then the field)' : ''}, got ${JSON.stringify(path)}.`
        )
    }
}
