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

// The stored data each diff is written over.
const baseline = { f: 'A', v: vector([1]), X: { f: 'A' } }

describe('diffCertainlyChangesData', () => {
    it.each([
        ['a plain value', { f: 'B' }],
        ['a nested plain value', { m: { k: 1 } }],
        ['an array', { tags: ['A', 'B'] }],
        ['a Firestore value type', { at: Timestamp.fromMillis(0) }],
        ['a vector', { v: vector([1, 2]) }],
        ['a GeoPoint', { at: new GeoPoint(1, 2) }],
        ['a timestamp in whole microseconds', { at: new Timestamp(0, 1000) }],
        [
            'an array of timestamps in whole microseconds',
            { at: [new Timestamp(0, 1000), { t: new Timestamp(1, 0) }] },
        ],
        ['deleteField()', { f: deleteField() }],
        ['a plain value beside a transform', { f: 'B', n: increment(1) }],
        ['a removed collection document', { X: deleteField() }],
        ['deleteField() of a nested field', { X: { f: deleteField() } }],
        ['an empty map', { m: {} }],
    ])('counts %s', (_, diff) => {
        expect(diffCertainlyChangesData(diff, baseline)).toBe(true)
    })

    it.each([
        ['arrayUnion', { tags: arrayUnion('A') }],
        ['arrayRemove', { tags: arrayRemove('A') }],
        ['increment', { n: increment(0) }],
        ['serverTimestamp', { at: serverTimestamp() }],
        [
            'a timestamp finer than a microsecond',
            { at: new Timestamp(0, 1001) },
        ],
        [
            'an array that holds a finer timestamp',
            { at: ['x', { t: new Timestamp(0, 1001) }] },
        ],
        ['NaN', { n: NaN }],
        ['an array that holds NaN', { samples: [1, NaN] }],
        ['undefined', { f: undefined }],
        ['an array that holds undefined', { list: [{ v: undefined }] }],
        ['an array with a hole', { list: Array(1) }],
        ['a vector that holds NaN', { v: vector([1, NaN]) }],
        ['a Date', { at: new Date(0) }],
        ['an array that holds a Date', { list: [new Date(0)] }],
        ['nested transforms', { X: { tags: arrayUnion('A') } }],
        ['deleteField() of a missing field', { g: deleteField() }],
        [
            'deleteField() inside a Firestore value',
            { v: { _values: deleteField() } },
        ],
        ['an empty diff', {}],
    ])('does not count %s alone', (_, diff) => {
        expect(diffCertainlyChangesData(diff, baseline)).toBe(false)
    })

    it('walks a very large map without building a list of its fields', () => {
        const large = Object.fromEntries(
            Array.from({ length: 200_000 }, (_, i) => [`k${i}`, undefined])
        )
        expect(diffCertainlyChangesData({ m: large }, baseline)).toBe(false)
    })
})
