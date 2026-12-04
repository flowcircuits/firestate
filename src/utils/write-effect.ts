import { deleteField, FieldValue, Timestamp } from 'firebase/firestore'

const DELETE_FIELD = deleteField()

const isMap = (value: unknown): value is Record<string, unknown> =>
    value !== null &&
    typeof value === 'object' &&
    Object.getPrototypeOf(value) === Object.prototype

const hasIsEqual = (
    value: unknown
): value is { isEqual: (other: unknown) => unknown } =>
    value !== null &&
    typeof value === 'object' &&
    'isEqual' in value &&
    typeof value.isEqual === 'function'

// The SDK writes an object with `_delegate` (a compat value) as its delegate,
// and an object with `_toProto` through that hook.
const isConvertedBySdk = (value: unknown): boolean =>
    value !== null &&
    typeof value === 'object' &&
    ('_delegate' in value || '_toProto' in value)

const ownValue = (record: Record<string, unknown>, key: string): unknown =>
    Object.hasOwn(record, key) ? record[key] : undefined

// Firestore stores a time as an instant to the microsecond, whatever its
// JavaScript class. A time with fractional parts has no exact instant here.
const storedInstant = (time: Timestamp | Date): string | undefined => {
    const at = time instanceof Date ? Timestamp.fromDate(time) : time
    if (!Number.isInteger(at.seconds) || !Number.isInteger(at.nanoseconds)) {
        return undefined
    }
    return `${at.seconds}.${Math.floor(at.nanoseconds / 1000)}`
}

/**
 * Whether Firestore certainly stores `written` as something other than
 * `stored`, the value it holds now (undefined when the field is missing).
 * The diff tells values apart by JavaScript prototype, identity and `!==`,
 * but Firestore stores data: a Timestamp subclass or a Date as its instant,
 * NaN as NaN, `undefined` not at all, and an array hole as null. When the
 * stored data can be the same, the answer is no.
 */
const storesDifferently = (written: unknown, stored: unknown): boolean => {
    if (written === undefined) return false
    // Such an object can store the same data as anything.
    if (isConvertedBySdk(written)) return false
    if (stored === undefined) return true
    if (written instanceof Timestamp || written instanceof Date) {
        if (!(stored instanceof Timestamp)) return true
        const instant = storedInstant(written)
        return instant !== undefined && instant !== storedInstant(stored)
    }
    if (typeof written === 'number') {
        if (typeof stored !== 'number') return true
        return Number.isNaN(written)
            ? !Number.isNaN(stored)
            : written !== stored
    }
    if (Array.isArray(written)) {
        // Firestore reads an array through its iterator, which a subclass or
        // an own iterator can change.
        if (
            Object.getPrototypeOf(written) !== Array.prototype ||
            Object.hasOwn(written, Symbol.iterator)
        ) {
            return false
        }
        if (!Array.isArray(stored) || written.length !== stored.length) {
            return true
        }
        // Array.from visits holes; Firestore stores holes and undefined as
        // null.
        return Array.from(written).some((item, i) =>
            storesDifferently(item ?? null, stored[i])
        )
    }
    if (isMap(written)) {
        if (!isMap(stored)) return true
        // A whole map replaces the stored one, without its undefined fields.
        return (
            Object.keys(stored).some(
                (key) => ownValue(written, key) === undefined
            ) ||
            Object.keys(written).some((key) =>
                storesDifferently(written[key], ownValue(stored, key))
            )
        )
    }
    if (written === null || typeof written !== 'object') {
        return written !== stored
    }
    // Any other Firestore value (a GeoPoint, Bytes, a reference, a vector)
    // writes data that its JavaScript comparison may not show (coordinates
    // given as strings, an overridden toArray, a subclass), so it counts only
    // as a change of type. The SDK rejects any other object.
    return hasIsEqual(written) && !hasIsEqual(stored)
}

/**
 * Whether writing `diff` over `baseline` certainly changes the stored data,
 * so that Firestore raises a listener event for it. A value counts only when
 * Firestore certainly stores it differently from what `baseline` holds at
 * that path, and `deleteField()` only for a field that exists there through
 * plain maps. A FieldValue transform (`arrayUnion`, `arrayRemove`,
 * `increment`, `serverTimestamp`) does not count: some leave the value as it
 * is. A value the check cannot read (a Date out of Firestore's range, for
 * example) makes the write uncertain; the write itself then reports the
 * error.
 */
export const diffCertainlyChangesData = (
    diff: Record<string, unknown>,
    baseline: unknown
): boolean => {
    try {
        return certainlyChanges(diff, baseline)
    } catch {
        return false
    }
}

const certainlyChanges = (
    diff: Record<string, unknown>,
    baseline: unknown
): boolean =>
    Object.entries(diff).some(([key, value]) => {
        const stored = isMap(baseline) ? ownValue(baseline, key) : undefined
        if (value instanceof FieldValue) {
            return (
                isMap(baseline) &&
                Object.hasOwn(baseline, key) &&
                DELETE_FIELD.isEqual(value)
            )
        }
        if (
            isMap(value) &&
            !isConvertedBySdk(value) &&
            Object.keys(value).length > 0
        ) {
            // Field paths beneath a stored Firestore value or array address
            // data its JavaScript form may not show (a vector is stored as a
            // map with a value field, for one).
            if (
                stored !== null &&
                typeof stored === 'object' &&
                !isMap(stored)
            ) {
                return false
            }
            return certainlyChanges(value, stored)
        }
        return storesDifferently(value, stored)
    })
