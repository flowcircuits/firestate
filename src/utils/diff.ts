import {
    deleteField,
    DocumentReference,
    FieldPath,
    FieldValue,
    serverTimestamp,
    Timestamp,
    WithFieldValue,
} from 'firebase/firestore'
import type { DeepPartial, FirestoreObject } from '../types'

/**
 * Check if a value is a plain object (not array, null, or special Firestore type)
 */
const isPlainObject = (value: unknown): value is Record<string, unknown> =>
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    !(value instanceof Timestamp) &&
    Object.getPrototypeOf(value) === Object.prototype

/**
 * Check if a value is a Firestore opaque type: a FieldValue sentinel
 * (`serverTimestamp`, `deleteField`, `increment`, `arrayUnion`,
 * `arrayRemove`, …) or a value type the SDK ships with its own identity
 * semantics (`Timestamp`, `GeoPoint`, `Bytes`, `VectorValue`). They all
 * expose `.isEqual()` and have a non-plain prototype. A `DocumentReference`
 * from the modular SDK has no `.isEqual()`, so this returns `false` for it;
 * {@link deepClone} recognizes it by class.
 *
 * The diff / clone pipeline must treat these as **opaque**: never iterate
 * their keys, never substitute their values, never compare them by `===`.
 * Doing any of those silently breaks the write path — see the C1
 * regression where `serverTimestamp()` was replaced with `Timestamp.now()`
 * before reaching Firestore.
 */
const isFirestoreOpaque = (
    value: unknown
): value is { isEqual: (other: unknown) => boolean } => {
    if (value === null || typeof value !== 'object') return false
    if (Object.getPrototypeOf(value) === Object.prototype) return false
    return (
        'isEqual' in value &&
        typeof (value as { isEqual: unknown }).isEqual === 'function'
    )
}

/**
 * Compare two Firestore opaque values with `.isEqual`, but only when both
 * have the same prototype. Some SDK types (`VectorValue`, `Bytes`) read the
 * argument's private fields without a type check, so their `.isEqual` throws
 * when it gets a value of another kind (for example a `serverTimestamp()`
 * sentinel).
 */
const opaqueEqual = (a: unknown, b: unknown): boolean =>
    isFirestoreOpaque(a) &&
    isFirestoreOpaque(b) &&
    Object.getPrototypeOf(a) === Object.getPrototypeOf(b) &&
    a.isEqual(b)

/**
 * Whether a `Date` holds exactly the same instant as another `Date` or a
 * `Timestamp`. Firestore accepts a `Date` but stores and returns a
 * `Timestamp`, so the snapshot that confirms a `Date` edit holds it in that
 * form. A `Timestamp` with a fraction of a millisecond equals no `Date`. Two
 * Timestamps compare through {@link opaqueEqual}.
 */
const isSameInstant = (a: unknown, b: unknown): boolean => {
    if (b instanceof Date && !(a instanceof Date)) return isSameInstant(b, a)
    if (!(a instanceof Date)) return false
    if (b instanceof Date) return a.getTime() === b.getTime()
    return (
        b instanceof Timestamp &&
        b.nanoseconds % 1_000_000 === 0 &&
        b.toMillis() === a.getTime()
    )
}

// Reference sentinels used to identify specific FieldValue kinds. The
// Firebase SDK does not export the sentinel subclasses; the only stable
// way to ask "is this a serverTimestamp / deleteField?" is to construct a
// reference instance once and delegate to its `.isEqual()`. Hoisting them
// to module scope avoids reconstructing on every call.
const SERVER_TIMESTAMP_REF = serverTimestamp()
const DELETE_FIELD_REF = deleteField()

const isDeleteField = (value: unknown): boolean =>
    opaqueEqual(value, DELETE_FIELD_REF)

const isServerTimestamp = (value: unknown): boolean =>
    opaqueEqual(value, SERVER_TIMESTAMP_REF)

/**
 * Check if two values are deeply equal. A `Date` equals a `Timestamp` of
 * exactly the same instant.
 */
export const isDeepEqual = (a: unknown, b: unknown): boolean => {
    if (a === b) return true
    if (a === null || b === null) return false
    if (typeof a !== typeof b) return false

    if (Array.isArray(a) && Array.isArray(b)) {
        if (a.length !== b.length) return false
        return a.every((item, i) => isDeepEqual(item, b[i]))
    }

    if (isSameInstant(a, b)) return true

    // Opaque Firestore types delegate to their own `.isEqual`. Catches
    // Timestamp, DocumentReference, GeoPoint, Bytes, VectorValue and
    // every FieldValue sentinel kind.
    if (isFirestoreOpaque(a) && isFirestoreOpaque(b)) {
        return opaqueEqual(a, b)
    }

    if (isPlainObject(a) && isPlainObject(b)) {
        const keysA = Object.keys(a)
        const keysB = Object.keys(b)
        if (keysA.length !== keysB.length) return false
        return keysA.every((key) => isDeepEqual(a[key], b[key]))
    }

    return false
}

/**
 * Equality used solely to decide whether a write is a no-op (§3 of the
 * update-logic rewrite). Purpose-built to close the "Maximum update depth"
 * render loop, where a write whose result equals the current view must produce
 * NO new state identity. It differs from {@link isDeepEqual} in exactly the two
 * places that let the loop survive a naive guard:
 *
 * - `NaN` ≡ `NaN` (via `Object.is`). `computeDiff` compares primitives with
 *   `!==`, so a field that is `NaN` on both sides emits a spurious diff.
 * - An explicit-`undefined` key ≡ a missing key (`{x: undefined}` ≡ `{}`).
 *   `isDeepEqual` rejects these on a keys-length mismatch.
 *
 * Standalone ON PURPOSE — do NOT fold this into `isDeepEqual`. `computeDiff`
 * and `computeUndoDiff` depend on `isDeepEqual`'s current `NaN !== NaN` and
 * strict keys-length semantics; relaxing them there would change the wire
 * payload. Firestore opaque values (Timestamp, sentinels, refs) delegate to
 * their own `.isEqual`; arrays compare elementwise. Like `isDeepEqual`, a
 * `Date` equals a `Timestamp` of the same instant.
 */
export const valuesEqualForNoOp = (a: unknown, b: unknown): boolean =>
    valuesEqual(a, b, false)

/**
 * {@link valuesEqualForNoOp} for deciding whether consumers must see a new
 * value. Here a `Date` differs from a `Timestamp` of the same instant: code
 * that calls `.toDate()` must not keep the `Date` after the snapshot replaced
 * it with the stored `Timestamp`.
 */
export const valuesEqualForRender = (a: unknown, b: unknown): boolean =>
    valuesEqual(a, b, true)

const valuesEqual = (
    a: unknown,
    b: unknown,
    distinguishDates: boolean
): boolean => {
    // Primitive / reference identity, with `Object.is` so `NaN` ≡ `NaN`.
    if (Object.is(a, b)) return true

    if (a instanceof Date || b instanceof Date) {
        const sameForm = a instanceof Date && b instanceof Date
        return (sameForm || !distinguishDates) && isSameInstant(a, b)
    }

    // Opaque Firestore types compare by their own identity semantics.
    if (isFirestoreOpaque(a) || isFirestoreOpaque(b)) {
        return opaqueEqual(a, b)
    }

    if (Array.isArray(a) || Array.isArray(b)) {
        if (!Array.isArray(a) || !Array.isArray(b)) return false
        if (a.length !== b.length) return false
        return a.every((item, i) => valuesEqual(item, b[i], distinguishDates))
    }

    if (isPlainObject(a) && isPlainObject(b)) {
        // Union of keys: an explicit-`undefined` value on one side equals a
        // missing key on the other, because both recurse to
        // `valuesEqual(undefined, undefined) === true`.
        const keys = new Set([...Object.keys(a), ...Object.keys(b)])
        for (const key of keys) {
            if (!valuesEqual(a[key], b[key], distinguishDates)) return false
        }
        return true
    }

    return false
}

/**
 * Snapshot-side no-op collapse comparison over the observable fields shared by
 * DocumentState and CollectionState (§3/§4): returns `true` when something a
 * consumer can observe changed. `data` uses {@link valuesEqualForRender} so an
 * explicit-`undefined` ≡ missing key does not count as a change. Collection
 * state additionally checks `isActive` at the call site.
 */
export const observableStateChanged = (
    prev: {
        isLoading: boolean
        isSynced: boolean
        error: Error | undefined
        data: unknown
    },
    next: {
        isLoading: boolean
        isSynced: boolean
        error: Error | undefined
        data: unknown
    }
): boolean =>
    prev.isLoading !== next.isLoading ||
    prev.isSynced !== next.isSynced ||
    prev.error !== next.error ||
    !valuesEqualForRender(prev.data, next.data)

/**
 * Compute the minimal diff between two objects for Firestore updates.
 * Returns only the fields that changed, using deleteField() for removed fields.
 *
 * @param from - The original object (sync state)
 * @param to - The target object (local state)
 * @returns A partial object containing only changed fields
 */
export const computeDiff = <T extends FirestoreObject>(
    from: T,
    to: T | undefined
): WithFieldValue<DeepPartial<T>> => {
    if (to === undefined) {
        return deleteField() as WithFieldValue<DeepPartial<T>>
    }

    const diff: Record<string, unknown> = {}

    // Check for changed or added fields
    for (const key of Object.keys(to)) {
        const fromValue = from[key]
        const toValue = to[key]

        // Arrays are compared by value and replaced entirely
        if (Array.isArray(toValue)) {
            if (!isDeepEqual(fromValue, toValue)) {
                diff[key] = toValue
            }
            continue
        }

        // Nested objects get recursive diff
        if (isPlainObject(toValue)) {
            if (!isDeepEqual(fromValue, toValue)) {
                const nestedDiff = computeDiff(
                    (fromValue as Record<string, unknown>) ?? {},
                    toValue
                )
                if (Object.keys(nestedDiff).length > 0) {
                    diff[key] = nestedDiff
                }
            }
            continue
        }

        // Firestore opaque values — sentinels (serverTimestamp,
        // arrayUnion, …) and value types (Timestamp, DocumentReference,
        // …). Compare via `.isEqual` so identical-by-value Timestamps
        // don't show up as spurious diffs every sync; pass the value
        // through unchanged so sentinels survive into the write payload
        // for the server to expand.
        if (isFirestoreOpaque(toValue)) {
            if (
                !opaqueEqual(toValue, fromValue) &&
                !isSameInstant(toValue, fromValue)
            ) {
                diff[key] = toValue
            }
            continue
        }

        // Primitives are compared directly, and a Date by its instant
        if (
            toValue !== undefined &&
            fromValue !== toValue &&
            !isSameInstant(fromValue, toValue)
        ) {
            diff[key] = toValue
        }
    }

    // Check for removed fields. Only `undefined` triggers a delete — `null`
    // is a valid Firestore value and is preserved via the primitive-comparison
    // branch above.
    for (const key of Object.keys(from)) {
        if (to[key] === undefined) {
            diff[key] = deleteField()
        }
    }

    return diff as WithFieldValue<DeepPartial<T>>
}

/**
 * Strip FieldValue sentinels from a freshly-computed `edits` object when they
 * match a write the server has already durably accepted (`committed`).
 *
 * A sentinel (`serverTimestamp`, `increment`, `arrayUnion`, `arrayRemove`) is a
 * fire-once write intent: the client ships the sentinel, the server resolves it
 * to a concrete value, and the confirming snapshot carries that value. The
 * snapshot rebase re-derives pending edits with `computeDiff` and re-applies
 * them over the new server truth — but a sentinel can never compare equal to
 * its own resolved value (`isDeepEqual` only delegates to `.isEqual` when both
 * sides are opaque), so a committed sentinel would be re-derived and re-written
 * on every snapshot forever (and a non-idempotent `increment` would re-apply
 * each loop — data corruption).
 *
 * The fix: once a write's promise resolves, the caller records its payload as
 * `committed`. On the next snapshot the rebase calls this to drop any sentinel
 * that sits at the same path AND is `.isEqual` to the committed one — it has
 * landed, so the server's value is now the truth. Everything else is preserved:
 * a not-yet-sent sentinel (no `committed` entry), a re-edited sentinel (a
 * different `.isEqual` result), and every plain value flow through untouched,
 * so genuine pending edits and collaborator merges are unaffected.
 *
 * `edits` is mutated in place (it is always a fresh `computeDiff` result).
 * Recurses into plain objects, so collection diffs keyed by docId converge too:
 * when a doc's nested diff empties out, the doc entry itself is removed.
 *
 * @internal
 */
export const dropCommittedSentinels = (
    edits: Record<string, unknown>,
    committed: Record<string, unknown> | null | undefined
): Record<string, unknown> => {
    if (!committed) return edits
    for (const key of Object.keys(edits)) {
        const value = edits[key]
        const sent = committed[key]
        if (isFirestoreOpaque(value)) {
            if (opaqueEqual(value, sent)) {
                delete edits[key]
            }
        } else if (isPlainObject(value) && isPlainObject(sent)) {
            dropCommittedSentinels(value, sent)
            if (Object.keys(value).length === 0) {
                delete edits[key]
            }
        }
    }
    return edits
}

/**
 * Copy into `target` each transform sentinel that `a` and `b` share. They are
 * compared by identity: each `serverTimestamp()` or `increment()` call makes a
 * new object, so a transform requested again in a later edit is not shared.
 *
 * @internal
 */
export const withSharedTransforms = <T extends FirestoreObject>(
    target: T,
    a: FirestoreObject,
    b: FirestoreObject
): T => {
    const result: Record<string, unknown> = { ...target }
    for (const [key, value] of Object.entries(a)) {
        const other = b[key]
        if (value instanceof FieldValue) {
            if (value === other) result[key] = value
        } else if (isPlainObject(value) && isPlainObject(other)) {
            const current = result[key]
            if (value === current) continue
            // The map can be new in both. Add it only to hold a transform.
            const isMap = isPlainObject(current)
            const nested = withSharedTransforms(
                isMap ? current : {},
                value,
                other
            )
            if (isMap || !isDiffEmpty(nested)) result[key] = nested
        }
    }
    return result as T
}

/**
 * Whether a snapshot can hold another value than the one written: a transform
 * sentinel, or a value without `.isEqual` such as a `DocumentReference`. An
 * array is when one of its items is. A `Date` is stored as a `Timestamp`, but
 * it compares exactly with one (`isSameInstant`), so it is not on this list.
 */
const isStoredDifferently = (value: unknown): boolean => {
    if (value instanceof FieldValue) return true
    if (Array.isArray(value)) return value.some(isStoredDifferently)
    if (isPlainObject(value)) {
        return Object.values(value).some(isStoredDifferently)
    }
    return (
        value !== null &&
        typeof value === 'object' &&
        !(value instanceof Date) &&
        !isFirestoreOpaque(value)
    )
}

/**
 * Apply a Firestore diff to a target object in place (mutating).
 * Handles deleteField(), serverTimestamp(), and nested objects.
 *
 * Most code should use `applyDiff` (immutable) instead.
 * This mutable version is useful for performance-critical paths
 * where you're already working with a cloned object.
 *
 * @param target - The object to mutate
 * @param diff - The diff to apply
 */
export const applyDiffMutable = (
    target: FirestoreObject,
    diff: Record<string, unknown>
): void => {
    for (const key of Object.keys(diff)) {
        const value = (diff as Record<string, unknown>)[key]

        // Firestore opaque values: FieldValue sentinels and value types.
        if (isFirestoreOpaque(value)) {
            // `deleteField()` is structural — actually drop the key from
            // the local view. Matches what Firestore does on commit, and
            // what `computeDiff`'s removed-field branch round-trips back
            // out to a sentinel on the next diff.
            if (isDeleteField(value)) {
                delete (target as Record<string, unknown>)[key]
                continue
            }
            // Every other opaque value (serverTimestamp, increment,
            // arrayUnion/Remove, Timestamp, DocumentReference, GeoPoint,
            // Bytes, VectorValue, …) is preserved by reference. Sentinels
            // must reach Firestore in their original form so the server
            // can expand them; value types must keep their prototype.
            //
            // `serverTimestamp()` used to be substituted with
            // `Timestamp.now()` here, which silently shipped client clock
            // time to Firestore. The optimistic-display companion lives
            // in document.ts / collection.ts as `displayOverrides`.
            ;(target as Record<string, unknown>)[key] = value
            continue
        }

        // Handle nested objects
        if (isPlainObject(value)) {
            const existingValue = (target as Record<string, unknown>)[key]
            if (!isPlainObject(existingValue)) {
                ;(target as Record<string, unknown>)[key] = {}
            }
            applyDiffMutable(
                (target as Record<string, unknown>)[key] as FirestoreObject,
                value as Record<string, unknown>
            )
            continue
        }

        // Handle primitives and arrays
        ;(target as Record<string, unknown>)[key] = value
    }
}

/**
 * Create a deep clone of an object that's safe for Firestore operations.
 *
 * Firestore opaque values (FieldValue sentinels, Timestamp,
 * DocumentReference, GeoPoint, Bytes, VectorValue) are returned **by
 * reference**. They are immutable from the user's perspective; cloning
 * them by walking keys would either lose their prototype — turning a
 * `DocumentReference` into a plain object Firestore can't recognize —
 * or destroy a sentinel that needed to reach the server intact.
 */
export const deepClone = <T>(value: T): T => {
    if (value === null || typeof value !== 'object') {
        return value
    }

    // A modular DocumentReference has no `.isEqual`, so isFirestoreOpaque
    // misses it. Walking its keys would recurse through the SDK's internals.
    if (isFirestoreOpaque(value) || value instanceof DocumentReference) {
        return value
    }

    // A Date has no own keys, so walking it would return `{}`.
    if (value instanceof Date) {
        return new Date(value) as T
    }

    if (Array.isArray(value)) {
        return value.map(deepClone) as T
    }

    const result: Record<string, unknown> = {}
    for (const key of Object.keys(value)) {
        result[key] = deepClone((value as Record<string, unknown>)[key])
    }
    return result as T
}

/**
 * Check if a diff is empty (no changes)
 */
export const isDiffEmpty = (diff: Record<string, unknown>): boolean =>
    Object.keys(diff).length === 0

/**
 * Flatten a nested diff object to dot notation for use with Firestore's updateDoc.
 *
 * This converts:
 * ```
 * { building: { floors: 5, height: 100 }, name: 'Test' }
 * ```
 * To:
 * ```
 * { 'building.floors': 5, 'building.height': 100, 'name': 'Test' }
 * ```
 *
 * Arrays, FieldValue sentinels (deleteField, serverTimestamp, …) and
 * Firestore value types (Timestamp, DocumentReference, GeoPoint, Bytes,
 * VectorValue) are NOT flattened — they're preserved at their path so
 * Firestore receives them in their original form.
 *
 * ⚠️ The dot-joined keys this produces are AMBIGUOUS to Firestore if any map
 * key itself contains a "." (e.g. an email key `a@b.com`): `updateDoc` parses
 * the "." as a path separator and writes to the wrong nested field. The
 * write path uses {@link flattenDiffToFieldPaths} + `FieldPath` instead, which
 * keeps every segment literal. Reach for this only when dotted-string keys are
 * what you actually want.
 *
 * @param diff - The nested diff object
 * @param prefix - Internal: current path prefix for recursion
 * @returns Flattened object with dotted keys
 */
export const flattenDiff = (
    diff: Record<string, unknown>,
    prefix = ''
): Record<string, unknown> => {
    const result: Record<string, unknown> = {}

    for (const key of Object.keys(diff)) {
        const value = diff[key]
        const path = prefix ? `${prefix}.${key}` : key

        // Arrays, FieldValue sentinels, and Firestore value types are
        // opaque from flatten's perspective — kept at the path verbatim.
        if (Array.isArray(value) || isFirestoreOpaque(value)) {
            result[path] = value
            continue
        }

        // Plain objects are recursively flattened
        if (isPlainObject(value)) {
            const nested = flattenDiff(value, path)
            Object.assign(result, nested)
            continue
        }

        // Primitives (strings, numbers, booleans, null)
        result[path] = value
    }

    return result
}

/**
 * Flatten a nested diff into a list of `{ segments, value }` entries, where
 * `segments` is the path expressed as an array of *literal* key segments
 * (never joined into a dotted string).
 *
 * This is the segment-preserving sibling of {@link flattenDiff}. It exists
 * because dot-joined string keys are ambiguous to Firestore: `updateDoc(ref,
 * { "users.a@b.com.role": 4 })` parses the `.` inside the email key as a path
 * separator and writes to `users → "a@b" → "com" → role` instead of the
 * literal key `"a@b.com"`. Feeding these segments to `new FieldPath(...segments)`
 * (with the variadic `updateDoc(ref, fieldPath, value, …)` form) keeps every
 * segment literal, so a "." inside a map key is never re-interpreted.
 *
 * The opaque/plain-object rules mirror {@link flattenDiff} exactly: arrays,
 * FieldValue sentinels (deleteField, serverTimestamp, …), and Firestore value
 * types (Timestamp, DocumentReference, GeoPoint, Bytes, VectorValue) ride
 * through verbatim at their path; only plain objects are recursed into.
 *
 * @param diff - The nested diff object
 * @param prefix - Internal: accumulated path segments for recursion
 * @returns Flat list of `{ segments, value }` entries
 */
export const flattenDiffToFieldPaths = (
    diff: Record<string, unknown>,
    prefix: string[] = []
): Array<{ segments: string[]; value: unknown }> => {
    const result: Array<{ segments: string[]; value: unknown }> = []

    for (const key of Object.keys(diff)) {
        const value = diff[key]
        const segments = [...prefix, key]

        // Arrays, FieldValue sentinels, and Firestore value types are
        // opaque from flatten's perspective — kept at the path verbatim.
        if (Array.isArray(value) || isFirestoreOpaque(value)) {
            result.push({ segments, value })
            continue
        }

        // Plain objects are recursively flattened
        if (isPlainObject(value)) {
            result.push(...flattenDiffToFieldPaths(value, segments))
            continue
        }

        // Primitives (strings, numbers, booleans, null)
        result.push({ segments, value })
    }

    return result
}

/**
 * Build the variadic `(fieldPath, value, …)` argument list for the
 * `updateDoc(ref, …)` / `batch.update(ref, …)` form from a nested diff. Each
 * segment array becomes a literal `FieldPath`, so a "." inside a map key (e.g.
 * the email key `a@b.com`) stays a single segment instead of being re-parsed
 * as a path separator. Returns `[]` for an empty diff — callers should skip
 * the update entirely in that case.
 */
export const diffToFieldPathArgs = (
    diff: Record<string, unknown>
): unknown[] =>
    flattenDiffToFieldPaths(diff).flatMap((e) => [
        new FieldPath(...e.segments),
        e.value,
    ])

/**
 * Merge two diffs together, with the second taking precedence
 */
export const mergeDiffs = <T extends FirestoreObject>(
    first: WithFieldValue<DeepPartial<T>>,
    second: WithFieldValue<DeepPartial<T>>
): WithFieldValue<DeepPartial<T>> => {
    const result = deepClone(first) as Record<string, unknown>

    for (const key of Object.keys(second)) {
        const firstValue = result[key]
        const secondValue = (second as Record<string, unknown>)[key]

        if (isPlainObject(firstValue) && isPlainObject(secondValue)) {
            result[key] = mergeDiffs(
                firstValue as WithFieldValue<DeepPartial<FirestoreObject>>,
                secondValue as WithFieldValue<DeepPartial<FirestoreObject>>
            )
        } else {
            result[key] = secondValue
        }
    }

    return result as WithFieldValue<DeepPartial<T>>
}

/**
 * Apply a diff to an object, returning a new object.
 * The original object is not modified.
 *
 * Structurally shared: only the objects on a changed path are copied. Every
 * subtree the diff does not change keeps its identity, and a diff that changes
 * nothing returns `state` itself. Treat both the input and the result as
 * immutable — they share those subtrees. The diff itself is never stored: its
 * plain objects and arrays are copied, so the caller keeps ownership of them.
 *
 * @example
 * ```ts
 * const original = { name: 'Project', count: 5, building: { floors: 2 } }
 * const diff = { name: 'Updated', count: deleteField() }
 * const result = applyDiff(original, diff)
 * // result = { name: 'Updated', building: { floors: 2 } }
 * // result.building === original.building; original is unchanged
 * ```
 */
export const applyDiff = <T extends FirestoreObject>(
    state: T,
    diff: WithFieldValue<DeepPartial<T>>
): T => {
    const source = state as Record<string, unknown>
    let result: Record<string, unknown> | undefined

    for (const key of Object.keys(diff)) {
        const value = (diff as Record<string, unknown>)[key]
        const current = source[key]

        // `deleteField()` drops the key; see applyDiffMutable.
        if (isDeleteField(value)) {
            if (key in source) {
                result ??= { ...source }
                delete result[key]
            }
            continue
        }

        // Opaque values and primitives replace by reference; plain objects
        // merge recursively onto the current plain value (or a new one). An
        // array keeps the current one when equal, otherwise it is copied so
        // the caller's array never becomes (frozen) state. A Date also keeps
        // an equal current value, so a confirmed Date edit takes the stored
        // Timestamp.
        const next = isPlainObject(value)
            ? applyDiff(
                  (isPlainObject(current) ? current : {}) as FirestoreObject,
                  value as WithFieldValue<DeepPartial<FirestoreObject>>
              )
            : Array.isArray(value)
              ? isDeepEqual(current, value)
                  ? current
                  : deepClone(value)
              : isSameInstant(current, value)
                ? current
                : value

        if (!(key in source) || !Object.is(next, current)) {
            result ??= { ...source }
            result[key] = next
        }
    }

    return (result ?? state) as T
}

/**
 * Undo in `current` the change from `before` to `after`: every path that change
 * touched gets its `before` value back, and all other paths stay as they are.
 *
 * Use this instead of `applyDiff(current, computeDiff(after, before))`, which
 * cannot bring back a removed empty map because a diff has no entry for it.
 *
 * With `onlyShown`, leave a path alone when `current` does not show its `after`
 * value there. An `after` value that {@link isStoredDifferently} counts as shown
 * when the value is no longer `before`.
 *
 * @internal
 */
export const revertChange = <T extends FirestoreObject>(
    current: T,
    before: T,
    after: T,
    onlyShown = false
): T => {
    const result: Record<string, unknown> = { ...current }
    for (const key of new Set([
        ...Object.keys(before),
        ...Object.keys(after),
    ])) {
        const beforeValue = before[key]
        const afterValue = after[key]
        const currentValue = result[key]
        if (isDeepEqual(beforeValue, afterValue)) continue
        const isNested =
            isPlainObject(beforeValue) &&
            isPlainObject(afterValue) &&
            isPlainObject(currentValue)
        if (onlyShown && !isNested) {
            const isShown = isStoredDifferently(afterValue)
                ? !valuesEqualForNoOp(currentValue, beforeValue)
                : valuesEqualForNoOp(currentValue, afterValue)
            if (!isShown) continue
        }
        if (beforeValue === undefined) {
            delete result[key]
        } else if (isNested) {
            result[key] = revertChange(
                currentValue,
                beforeValue,
                afterValue,
                onlyShown
            )
        } else {
            result[key] = beforeValue
        }
    }
    return result as T
}

/**
 * Return `next`, but reuse every subtree of `prev` that is deeply equal to the
 * matching subtree of `next`. When the whole value is equal, `prev` itself is
 * returned. Lets a fresh snapshot keep the identity of everything that did not
 * change, so reference-based memoization downstream holds.
 *
 * Plain objects and arrays are walked. Firestore opaque values reuse `prev`
 * when `.isEqual` says they match. Equality is strict, like
 * {@link isDeepEqual}: an explicit-`undefined` key differs from a missing key.
 * It is also strict about form: a `Timestamp` never becomes an equal `Date`.
 *
 * @internal
 */
export const replaceEqualDeep = <T>(prev: unknown, next: T): T => {
    if (Object.is(prev, next)) return next

    if (isFirestoreOpaque(prev) && isFirestoreOpaque(next)) {
        return (opaqueEqual(prev, next) ? prev : next) as T
    }

    if (prev instanceof Date && next instanceof Date) {
        return (isSameInstant(prev, next) ? prev : next) as T
    }

    if (Array.isArray(prev) && Array.isArray(next)) {
        let equal = prev.length === next.length
        const result = next.map((item, index) => {
            const shared = replaceEqualDeep(prev[index], item)
            if (index >= prev.length || shared !== prev[index]) equal = false
            return shared
        })
        return (equal ? prev : result) as T
    }

    if (isPlainObject(prev) && isPlainObject(next)) {
        const nextRecord = next as Record<string, unknown>
        const keys = Object.keys(nextRecord)
        let equal = keys.length === Object.keys(prev).length
        const result: Record<string, unknown> = {}
        for (const key of keys) {
            const shared = replaceEqualDeep(prev[key], nextRecord[key])
            if (!(key in prev) || shared !== prev[key]) equal = false
            result[key] = shared
        }
        return (equal ? prev : result) as T
    }

    return next
}

/**
 * Freeze every plain object and array reachable from `value`, skipping
 * subtrees that are already frozen. Non-production builds freeze published
 * state, so code that mutates a structurally shared object throws at once
 * instead of silently corrupting the baseline that diffs are computed from.
 * Firestore opaque values are left alone.
 *
 * @internal
 */
export const freezeDeepInDevelopment = (value: unknown): void => {
    if (process.env.NODE_ENV === 'production') return
    freezeDeep(value)
}

const freezeDeep = (value: unknown): void => {
    if (value === null || typeof value !== 'object') return
    if (Object.isFrozen(value)) return
    if (!Array.isArray(value) && !isPlainObject(value)) return
    Object.freeze(value)
    for (const child of Object.values(value)) freezeDeep(child)
}

/**
 * Compute the undo diff that would reverse the effect of applying a diff to a state.
 *
 * Given a starting state and a diff that was (or will be) applied to it,
 * returns a new diff that when applied to the result would restore the original state.
 *
 * @example
 * ```ts
 * const startState = { name: 'Foo', count: 5 }
 * const diff = { name: 'Bar', count: deleteField() }
 *
 * // Apply the diff
 * const endState = applyDiff(startState, diff)
 * // endState = { name: 'Bar' }
 *
 * // Compute the undo
 * const undoDiff = computeUndoDiff(startState, diff)
 * // undoDiff = { name: 'Foo', count: 5 }
 *
 * // Applying undoDiff to endState restores startState
 * const restored = applyDiff(endState, undoDiff)
 * // restored = { name: 'Foo', count: 5 }
 * ```
 */
export const computeUndoDiff = <T extends FirestoreObject>(
    startState: T,
    diff: WithFieldValue<DeepPartial<T>>
): WithFieldValue<DeepPartial<T>> => {
    const endState = applyDiff(startState, diff)
    return computeDiff(endState, startState)
}

/**
 * Check if a diff affects a specific path (supports dot notation).
 *
 * @example
 * ```ts
 * const diff = { building: { floors: 5 }, name: 'Test' }
 *
 * diffContainsPath(diff, 'name') // true
 * diffContainsPath(diff, 'building') // true
 * diffContainsPath(diff, 'building.floors') // true
 * diffContainsPath(diff, 'building.height') // false
 * diffContainsPath(diff, 'other') // false
 * ```
 */
export const diffContainsPath = (
    diff: Record<string, unknown>,
    path: string
): boolean => {
    const parts = path.split('.')
    let current: unknown = diff

    for (const part of parts) {
        if (current === null || typeof current !== 'object') {
            return false
        }
        if (!(part in (current as Record<string, unknown>))) {
            return false
        }
        current = (current as Record<string, unknown>)[part]
    }

    return true
}

/**
 * Extract the value at a specific path from a diff (supports dot notation).
 * Returns undefined if the path doesn't exist in the diff.
 *
 * @example
 * ```ts
 * const diff = { building: { floors: 5, height: 100 }, name: 'Test' }
 *
 * extractDiffValue(diff, 'name') // 'Test'
 * extractDiffValue(diff, 'building') // { floors: 5, height: 100 }
 * extractDiffValue(diff, 'building.floors') // 5
 * extractDiffValue(diff, 'building.missing') // undefined
 * ```
 */
export const extractDiffValue = (
    diff: Record<string, unknown>,
    path: string
): unknown => {
    const parts = path.split('.')
    let current: unknown = diff

    for (const part of parts) {
        if (current === null || typeof current !== 'object') {
            return undefined
        }
        if (!(part in (current as Record<string, unknown>))) {
            return undefined
        }
        current = (current as Record<string, unknown>)[part]
    }

    return current
}

/**
 * Create a diff that sets a value at a specific path (supports dot notation).
 *
 * @example
 * ```ts
 * createDiffAtPath('name', 'New Name')
 * // { name: 'New Name' }
 *
 * createDiffAtPath('building.floors', 5)
 * // { building: { floors: 5 } }
 *
 * createDiffAtPath('building.config.enabled', true)
 * // { building: { config: { enabled: true } } }
 * ```
 */
export const createDiffAtPath = (
    path: string,
    value: unknown
): Record<string, unknown> => {
    const parts = path.split('.')
    const result: Record<string, unknown> = {}

    let current = result
    for (let i = 0; i < parts.length - 1; i++) {
        const part = parts[i]
        if (part === undefined) continue
        current[part] = {}
        current = current[part] as Record<string, unknown>
    }

    const lastPart = parts[parts.length - 1]
    if (lastPart !== undefined) {
        current[lastPart] = value
    }

    return result
}

/**
 * Invert a flattened diff back to nested object structure.
 * Opposite of flattenDiff.
 *
 * @example
 * ```ts
 * const flat = { 'building.floors': 5, 'building.height': 100, 'name': 'Test' }
 * const nested = unflattenDiff(flat)
 * // { building: { floors: 5, height: 100 }, name: 'Test' }
 * ```
 */
export const unflattenDiff = (
    flatDiff: Record<string, unknown>
): Record<string, unknown> => {
    const result: Record<string, unknown> = {}

    for (const [path, value] of Object.entries(flatDiff)) {
        const parts = path.split('.')

        let current = result
        for (let i = 0; i < parts.length - 1; i++) {
            const part = parts[i]
            if (part === undefined) continue
            if (!(part in current) || typeof current[part] !== 'object') {
                current[part] = {}
            }
            current = current[part] as Record<string, unknown>
        }

        const lastPart = parts[parts.length - 1]
        if (lastPart !== undefined) {
            current[lastPart] = value
        }
    }

    return result
}

// ---------------------------------------------------------------------------
// Display overrides
//
// `serverTimestamp()` sentinels need to survive `localState` so the write
// path can ship them to Firestore for server-side expansion (C1). That
// leaves the optimistic UI with a `FieldValue` object sitting at the
// field — components can't render it. The display-override layer
// captures `Timestamp.now()` at the moment a sentinel first enters
// `localState`, stores it keyed by JSON-encoded path segments, and
// substitutes it into the merged view at read time. The captured Timestamp is frozen for the
// lifetime of the sentinel (it doesn't drift forward on re-renders), and
// the entry is dropped automatically once the sentinel leaves
// `localState` — either because the server ack cleared `localState`, or
// because the user overwrote that path with an explicit value.
//
// Scope: only `serverTimestamp()` gets a display override. `increment`,
// `arrayUnion`, and `arrayRemove` would need access to the SDK's
// non-public internal fields (`_operand`, `_elements`) to compute a
// display value; consumers using those should gate their render code on
// the field not being a sentinel.
// ---------------------------------------------------------------------------

/**
 * Walk a state object collecting every JSON-encoded segment path that holds
 * a `serverTimestamp()` sentinel. Arrays are not traversed — Firestore
 * doesn't allow sentinels inside arrays. Non-plain objects (Timestamps,
 * DocumentReferences, …) are leaves. JSON encoding preserves literal dots
 * (and other special characters) while giving paths stable Map/Set identity.
 *
 * @internal
 */
export const collectServerTimestampPaths = (
    state: Record<string, unknown> | null | undefined,
    prefix: string[] = [],
    out: Set<string> = new Set()
): Set<string> => {
    if (!state) return out
    for (const key of Object.keys(state)) {
        const value = state[key]
        const path = [...prefix, key]
        if (isServerTimestamp(value)) {
            out.add(JSON.stringify(path))
            continue
        }
        if (isPlainObject(value)) {
            collectServerTimestampPaths(value, path, out)
        }
    }
    return out
}

/**
 * Reconcile a `displayOverrides` map against the current `localState`:
 *
 * - For each path that holds a `serverTimestamp()` sentinel but has no
 *   override yet, capture `Timestamp.now()` and store it (frozen-at-
 *   first-sighting).
 * - For each existing override whose path no longer holds a sentinel
 *   (sentinel was overwritten, or `localState` cleared on snapshot ack),
 *   drop it.
 *
 * The map is mutated in place. Pass a custom `now` for deterministic
 * tests; defaults to `Timestamp.now()`.
 *
 * @internal
 */
export const reconcileDisplayOverrides = (
    localState: Record<string, unknown> | null | undefined,
    overrides: Map<string, unknown>,
    now: () => unknown = () => Timestamp.now()
): void => {
    const currentPaths = collectServerTimestampPaths(localState)
    for (const path of currentPaths) {
        if (!overrides.has(path)) {
            overrides.set(path, now())
        }
    }
    for (const path of [...overrides.keys()]) {
        if (!currentPaths.has(path)) {
            overrides.delete(path)
        }
    }
}

/** Return a copy of `obj` with `value` at `parts`, copying only that path. */
const setAtPath = (
    obj: Record<string, unknown>,
    parts: string[],
    value: unknown
): Record<string, unknown> => {
    const [part, ...rest] = parts
    if (part === undefined) return obj
    const child = obj[part]
    return {
        ...obj,
        [part]: rest.length
            ? setAtPath(isPlainObject(child) ? child : {}, rest, value)
            : value,
    }
}

/**
 * Apply a JSON-encoded segment path → value override map to a merged view,
 * returning a new object. Used by document.ts / collection.ts to substitute display
 * values for sentinels still present in `localState`. Only the objects on an
 * override path are copied; everything else keeps its identity.
 *
 * @internal
 */
export const applyOverridesAtPaths = <T extends FirestoreObject>(
    merged: T,
    overrides: ReadonlyMap<string, unknown>
): T => {
    let result = merged as Record<string, unknown>
    for (const [path, value] of overrides) {
        result = setAtPath(result, JSON.parse(path) as string[], value)
    }
    return result as T
}
