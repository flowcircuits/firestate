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
    ])('counts %s', (_, diff) => {
        expect(diffCertainlyChangesData(diff)).toBe(true)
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
        ['an empty diff', {}],
    ])('does not count %s alone', (_, diff) => {
        expect(diffCertainlyChangesData(diff)).toBe(false)
    })
})
