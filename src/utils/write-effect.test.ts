import { describe, it, expect } from 'vitest'
import {
    arrayRemove,
    arrayUnion,
    deleteField,
    GeoPoint,
    increment,
    serverTimestamp,
    Timestamp,
    vector,
} from 'firebase/firestore'
import { diffCertainlyChangesData } from './write-effect'

class AppTimestamp extends Timestamp {}
class AppGeoPoint extends GeoPoint {}
class AppArray<T> extends Array<T> {}

// The stored data each diff is written over.
const baseline = {
    f: 'A',
    n: 1,
    nan: NaN,
    tags: ['A'],
    samples: [1, NaN],
    holes: [null],
    list: [{ a: 1, b: 2 }],
    at: new Timestamp(10, 0),
    times: [new Timestamp(10, 0)],
    place: new GeoPoint(1, 2),
    v: vector([1]),
    X: { f: 'A' },
}

describe('diffCertainlyChangesData', () => {
    it.each([
        ['a plain value', { f: 'B' }],
        ['a new field', { g: 'A' }],
        ['a nested plain value', { X: { f: 'B' } }],
        ['an array', { tags: ['A', 'B'] }],
        ['an array whose map lost a field', { list: [{ a: 1 }] }],
        ['a later instant', { at: new Timestamp(11, 0) }],
        ['a later instant as a Date', { at: new Date(11_000) }],
        [
            'a later instant as a Timestamp subclass',
            { at: new AppTimestamp(11, 0) },
        ],
        ['NaN over a number', { n: NaN }],
        ['a vector over a string', { f: vector([1, 2]) }],
        ['a new GeoPoint', { geo: new GeoPoint(1, 2) }],
        ['an empty map over a value', { f: {} }],
        ['deleteField()', { f: deleteField() }],
        ['deleteField() of a nested field', { X: { f: deleteField() } }],
        ['a removed collection document', { X: deleteField() }],
        ['a plain value beside a transform', { f: 'B', n: increment(1) }],
        [
            'a plain value beside a patch inside a vector',
            { f: 'B', v: { value: [1] } },
        ],
    ])('counts %s', (_, diff) => {
        expect(diffCertainlyChangesData(diff, baseline)).toBe(true)
    })

    it.each([
        ['arrayUnion', { tags: arrayUnion('A') }],
        ['arrayRemove', { tags: arrayRemove('A') }],
        ['increment', { n: increment(0) }],
        ['serverTimestamp', { at: serverTimestamp() }],
        ['nested transforms', { X: { tags: arrayUnion('A') } }],
        [
            'the stored instant as a Timestamp subclass',
            { at: new AppTimestamp(10, 0) },
        ],
        ['the stored instant as a Date', { at: new Date(10_000) }],
        [
            'the stored instant finer than a microsecond',
            { at: new Timestamp(10, 999) },
        ],
        ['an array of stored instants as Dates', { times: [new Date(10_000)] }],
        ['NaN over NaN', { nan: NaN }],
        ['an array that holds the stored NaN', { samples: [1, NaN] }],
        ['undefined', { f: undefined }],
        ['an array hole over null', { holes: Array(1) }],
        ['undefined in an array over null', { holes: [undefined] }],
        ['a vector that holds NaN', { v: vector([1, NaN]) }],
        [
            'a GeoPoint subclass over the stored point',
            { place: new AppGeoPoint(1, 2) },
        ],
        ['an object the SDK cannot store', { f: new (class Custom {})() }],
        [
            'a compat value the SDK unwraps',
            { list: [{ _delegate: { a: 1, b: 2 } }] },
        ],
        ['a compat reference', { f: { _delegate: 'A' } }],
        [
            'an object with its own serialization',
            {
                f: new (class Proto {
                    isEqual = () => false
                    _toProto = () => ({ stringValue: 'A' })
                })(),
            },
        ],
        ['an array subclass', { tags: AppArray.from(['A', 'B']) }],
        [
            'an array with its own iterator',
            {
                tags: Object.assign(['A', 'B'], {
                    [Symbol.iterator]: ['A'].values.bind(['A']),
                }),
            },
        ],
        ['a different vector', { v: vector([1, 2]) }],
        [
            'a vector with its own toArray',
            { v: Object.assign(vector([2]), { toArray: () => [1] }) },
        ],
        [
            'a GeoPoint with string coordinates',
            {
                place: new GeoPoint(
                    '1' as unknown as number,
                    '2' as unknown as number
                ),
            },
        ],
        ['a timestamp with fractional seconds', { at: new Timestamp(10.5, 0) }],
        [
            "a Date outside Firestore's range",
            { at: new Date('+010000-01-01T00:00:00.000Z') },
        ],
        ['deleteField() of a missing field', { g: deleteField() }],
        [
            'deleteField() inside a Firestore value',
            { v: { _values: deleteField() } },
        ],
        ['a patch inside a stored vector', { v: { value: [1] } }],
        ['a patch inside a stored array', { tags: { 0: 'B' } }],
        ['an empty diff', {}],
    ])('does not count %s', (_, diff) => {
        expect(diffCertainlyChangesData(diff, baseline)).toBe(false)
    })

    it('walks a very large map without building a list of its fields', () => {
        const large = Object.fromEntries(
            Array.from({ length: 200_000 }, (_, i) => [`k${i}`, undefined])
        )
        expect(diffCertainlyChangesData({ m: large }, baseline)).toBe(false)
    })
})
