import { describe, it, expect } from 'vitest'
import {
    Bytes,
    deleteField,
    GeoPoint,
    serverTimestamp,
    Timestamp,
    vector,
} from 'firebase/firestore'
import {
    computeDiff,
    applyDiff,
    applyDiffMutable,
    applyOverridesAtPaths,
    collectServerTimestampPaths,
    isDeepEqual,
    deepClone,
    isDiffEmpty,
    mergeDiffs,
    flattenDiff,
    flattenDiffToFieldPaths,
    reconcileDisplayOverrides,
    unflattenDiff,
    diffContainsPath,
    extractDiffValue,
    createDiffAtPath,
    computeUndoDiff,
    dropCommittedSentinels,
    freezeDeepInDevelopment,
    replaceEqualDeep,
    revertChange,
    valuesEqualForNoOp,
    valuesEqualForRender,
} from './diff'
import type { FirestoreObject } from '../types'

describe('diff utilities', () => {
    describe('isDeepEqual', () => {
        it('compares primitives', () => {
            expect(isDeepEqual(1, 1)).toBe(true)
            expect(isDeepEqual(1, 2)).toBe(false)
            expect(isDeepEqual('a', 'a')).toBe(true)
            expect(isDeepEqual('a', 'b')).toBe(false)
        })

        it('compares arrays', () => {
            expect(isDeepEqual([1, 2], [1, 2])).toBe(true)
            expect(isDeepEqual([1, 2], [1, 3])).toBe(false)
            expect(isDeepEqual([1, 2], [1])).toBe(false)
        })

        it('compares objects', () => {
            expect(isDeepEqual({ a: 1 }, { a: 1 })).toBe(true)
            expect(isDeepEqual({ a: 1 }, { a: 2 })).toBe(false)
            expect(isDeepEqual({ a: 1 }, { b: 1 })).toBe(false)
        })

        it('compares nested objects', () => {
            expect(isDeepEqual({ a: { b: 1 } }, { a: { b: 1 } })).toBe(true)
            expect(isDeepEqual({ a: { b: 1 } }, { a: { b: 2 } })).toBe(false)
        })
    })

    describe('deepClone', () => {
        it('clones primitives', () => {
            expect(deepClone(1)).toBe(1)
            expect(deepClone('a')).toBe('a')
        })

        it('clones arrays', () => {
            const arr = [1, 2, 3]
            const cloned = deepClone(arr)
            expect(cloned).toEqual(arr)
            expect(cloned).not.toBe(arr)
        })

        it('clones nested objects', () => {
            const obj = { a: { b: 1 } }
            const cloned = deepClone(obj)
            expect(cloned).toEqual(obj)
            expect(cloned).not.toBe(obj)
            expect(cloned.a).not.toBe(obj.a)
        })
    })

    describe('computeDiff', () => {
        it('detects changed fields', () => {
            const from = { name: 'old', count: 5 }
            const to = { name: 'new', count: 5 }
            const diff = computeDiff(from, to)
            expect(diff).toEqual({ name: 'new' })
        })

        it('detects added fields', () => {
            const from = { name: 'test' } as Record<string, unknown>
            const to = { name: 'test', count: 5 }
            const diff = computeDiff(from, to)
            expect(diff).toEqual({ count: 5 })
        })

        it('handles nested objects', () => {
            const from = { building: { floors: 5, height: 100 } }
            const to = { building: { floors: 10, height: 100 } }
            const diff = computeDiff(from, to)
            expect(diff).toEqual({ building: { floors: 10 } })
        })
    })

    describe('applyDiff', () => {
        it('applies changes immutably', () => {
            const original = { name: 'old', count: 5 }
            const diff = { name: 'new' }
            const result = applyDiff(original, diff)
            expect(result).toEqual({ name: 'new', count: 5 })
            expect(original).toEqual({ name: 'old', count: 5 })
        })

        it('handles nested objects', () => {
            const original = { building: { floors: 5, height: 100 } }
            const diff = { building: { floors: 10 } }
            const result = applyDiff(original, diff)
            expect(result).toEqual({ building: { floors: 10, height: 100 } })
        })

        it('copies only the changed path', () => {
            const original = {
                a: { x: 1, deep: { y: 2 } },
                b: { z: 3 },
                list: [1, 2],
            }
            const result = applyDiff(original, { a: { x: 5 } })
            expect(result).toEqual({
                a: { x: 5, deep: { y: 2 } },
                b: { z: 3 },
                list: [1, 2],
            })
            expect(result).not.toBe(original)
            expect(result.a).not.toBe(original.a)
            expect(result.a.deep).toBe(original.a.deep)
            expect(result.b).toBe(original.b)
            expect(result.list).toBe(original.list)
            expect(original.a.x).toBe(1)
        })

        it('returns the input when the diff changes nothing', () => {
            const original: { a: { x: number }; name: string; missing?: number } =
                { a: { x: 1 }, name: 'same' }
            expect(applyDiff(original, { a: { x: 1 }, name: 'same' })).toBe(
                original
            )
            expect(applyDiff(original, { missing: deleteField() })).toBe(
                original
            )
        })

        it('deletes fields without touching siblings', () => {
            const original = { a: { x: 1, y: 2 }, b: { z: 3 } }
            const result = applyDiff(original, { a: { y: deleteField() } })
            expect(result).toEqual({ a: { x: 1 }, b: { z: 3 } })
            expect(result.b).toBe(original.b)
            expect(original.a).toEqual({ x: 1, y: 2 })
        })

        it('never stores the diff object itself', () => {
            const nested = { x: 1 }
            const result = applyDiff({} as { a?: { x: number } }, { a: nested })
            expect(result.a).toEqual({ x: 1 })
            expect(result.a).not.toBe(nested)
        })

        it('copies a diff array, but keeps the current one when equal', () => {
            const original = { tags: ['a'], list: [{ x: 1 }] }
            const tags = ['b']
            const result = applyDiff(original, { tags, list: [{ x: 1 }] })
            expect(result.tags).toEqual(['b'])
            expect(result.tags).not.toBe(tags)
            expect(result.list).toBe(original.list)
        })

        it('works on frozen input', () => {
            const original = { a: { x: 1 }, b: { z: 3 } }
            freezeDeepInDevelopment(original)
            const result = applyDiff(original, { a: { x: 2 } })
            expect(result).toEqual({ a: { x: 2 }, b: { z: 3 } })
            expect(result.b).toBe(original.b)
        })
    })

    describe('replaceEqualDeep', () => {
        it('returns prev when the values are deeply equal', () => {
            const prev = { a: { x: 1 }, list: [{ y: 2 }] }
            expect(
                replaceEqualDeep(prev, { a: { x: 1 }, list: [{ y: 2 }] })
            ).toBe(prev)
        })

        it('reuses every equal subtree of a changed value', () => {
            const prev = { a: { x: 1 }, b: { z: 3 }, list: [{ y: 2 }, { y: 3 }] }
            const next = {
                a: { x: 1 },
                b: { z: 4 },
                list: [{ y: 2 }, { y: 5 }],
            }
            const result = replaceEqualDeep(prev, next)
            expect(result).toEqual(next)
            expect(result).not.toBe(prev)
            expect(result.a).toBe(prev.a)
            expect(result.b).not.toBe(prev.b)
            expect(result.list).not.toBe(prev.list)
            expect(result.list[0]).toBe(prev.list[0])
        })

        it('treats added, removed, and explicit-undefined keys as changes', () => {
            const prev: Record<string, unknown> = { a: 1 }
            expect(replaceEqualDeep(prev, { a: 1, b: 2 })).not.toBe(prev)
            const withB = { a: 1, b: 2 }
            expect(replaceEqualDeep(withB, prev)).not.toBe(withB)
            expect(replaceEqualDeep(withB, prev)).toEqual(prev)
            expect(replaceEqualDeep(prev, { a: 1, b: undefined })).not.toBe(
                prev
            )
            expect(replaceEqualDeep([1, 2], [1])).toEqual([1])
            expect(replaceEqualDeep([1], [1, 2])).toEqual([1, 2])
        })

        it('reuses equal Firestore value types', () => {
            const prev = { at: Timestamp.fromMillis(1000) }
            const result = replaceEqualDeep(prev, {
                at: Timestamp.fromMillis(1000),
            })
            expect(result).toBe(prev)
            const changed = replaceEqualDeep(prev, {
                at: Timestamp.fromMillis(2000),
            })
            expect(changed.at.toMillis()).toBe(2000)
        })

        it('returns next for values of a different shape', () => {
            const next = { a: 1 }
            expect(replaceEqualDeep(undefined, next)).toBe(next)
            expect(replaceEqualDeep([1], next)).toBe(next)
        })
    })

    describe('freezeDeepInDevelopment', () => {
        it('freezes plain objects and arrays but not Firestore value types', () => {
            const at = Timestamp.fromMillis(1000)
            const value = { a: { list: [{ x: 1 }] }, at }
            freezeDeepInDevelopment(value)
            expect(Object.isFrozen(value)).toBe(true)
            expect(Object.isFrozen(value.a.list[0])).toBe(true)
            expect(Object.isFrozen(at)).toBe(false)
            expect(() => {
                ;(value.a.list[0] as { x: number }).x = 2
            }).toThrow(TypeError)
        })
    })

    describe('applyDiffMutable', () => {
        it('mutates the target object', () => {
            const target = { name: 'old', count: 5 }
            applyDiffMutable(target, { name: 'new' })
            expect(target).toEqual({ name: 'new', count: 5 })
        })
    })

    describe('isDiffEmpty', () => {
        it('returns true for empty diff', () => {
            expect(isDiffEmpty({})).toBe(true)
        })

        it('returns false for non-empty diff', () => {
            expect(isDiffEmpty({ name: 'test' })).toBe(false)
        })
    })

    describe('mergeDiffs', () => {
        it('merges two diffs with second taking precedence', () => {
            const first = { name: 'first', count: 1 }
            const second = { name: 'second' }
            const merged = mergeDiffs(first, second)
            expect(merged).toEqual({ name: 'second', count: 1 })
        })

        it('deep merges nested objects', () => {
            const first = { building: { floors: 5, height: 100 } }
            const second = { building: { floors: 10 } }
            const merged = mergeDiffs(first, second)
            expect(merged).toEqual({ building: { floors: 10, height: 100 } })
        })
    })

    describe('flattenDiff', () => {
        it('flattens nested object to dot notation', () => {
            const nested = { building: { floors: 5, height: 100 }, name: 'Test' }
            const flat = flattenDiff(nested)
            expect(flat).toEqual({
                'building.floors': 5,
                'building.height': 100,
                'name': 'Test',
            })
        })

        it('preserves arrays without flattening', () => {
            const nested = { tags: ['a', 'b'] }
            const flat = flattenDiff(nested)
            expect(flat).toEqual({ tags: ['a', 'b'] })
        })
    })

    describe('flattenDiffToFieldPaths', () => {
        // Faithful simulation of how Firestore applies a variadic
        // `updateDoc(ref, fieldPath, value, …)` write: each segment is a
        // LITERAL key (no dot-splitting), missing parents are created, and a
        // deleteField() sentinel removes the leaf key. Applying the flattened
        // entries this way is exactly what a variadic FieldPath write does on
        // the server.
        const applyEntries = (
            base: Record<string, unknown>,
            entries: Array<{ segments: string[]; value: unknown }>
        ): Record<string, unknown> => {
            const root = deepClone(base)
            for (const { segments, value } of entries) {
                const path = [...segments]
                const leaf = path.pop()!
                let cur = root as Record<string, unknown>
                for (const seg of path) {
                    if (
                        cur[seg] === null ||
                        typeof cur[seg] !== 'object' ||
                        Array.isArray(cur[seg])
                    ) {
                        cur[seg] = {}
                    }
                    cur = cur[seg] as Record<string, unknown>
                }
                if (
                    value !== null &&
                    typeof value === 'object' &&
                    'isEqual' in value &&
                    (value as { isEqual: (o: unknown) => boolean }).isEqual(
                        deleteField()
                    )
                ) {
                    delete cur[leaf]
                } else {
                    cur[leaf] = value
                }
            }
            return root
        }

        it('emits literal path segments instead of dot-joined strings', () => {
            const nested = { building: { floors: 5, height: 100 }, name: 'Test' }
            const entries = flattenDiffToFieldPaths(nested)
            expect(entries).toEqual([
                { segments: ['building', 'floors'], value: 5 },
                { segments: ['building', 'height'], value: 100 },
                { segments: ['name'], value: 'Test' },
            ])
        })

        it('keeps a dotted map key (email) as a single literal segment', () => {
            const diff = { users: { 'tryston@hvakr.com': { role: 4 } } }
            const entries = flattenDiffToFieldPaths(diff)
            expect(entries).toEqual([
                {
                    segments: ['users', 'tryston@hvakr.com', 'role'],
                    value: 4,
                },
            ])
        })

        it('updating an email-keyed sub-field hits the right key, not a mis-split nesting', () => {
            const server = { users: { 'a@b.com': { role: 1 } } }
            const entries = flattenDiffToFieldPaths({
                users: { 'a@b.com': { role: 4 } },
            })
            const result = applyEntries(server, entries) as {
                users: Record<string, { role?: number } | undefined>
            }
            expect(result.users['a@b.com']?.role).toBe(4)
            // No `users → "a@b" → "com"` nesting from a mis-split dot.
            expect(result.users['a@b']).toBeUndefined()
        })

        it('adds a brand-new email key under its literal name', () => {
            const server = { users: { 'old@x.com': { role: 2 } } }
            const entries = flattenDiffToFieldPaths({
                users: { 'new@x.com': { role: 1 } },
            })
            const result = applyEntries(server, entries) as {
                users: Record<string, { role?: number } | undefined>
            }
            expect(result.users['new@x.com']?.role).toBe(1)
            expect(result.users['old@x.com']?.role).toBe(2)
            expect(result.users['new@x']).toBeUndefined()
        })

        it('carries a deleteField() sentinel through at an email-keyed path', () => {
            const sentinel = deleteField()
            const entries = flattenDiffToFieldPaths({
                users: { 'a@b.com': sentinel },
            })
            expect(entries).toEqual([
                { segments: ['users', 'a@b.com'], value: sentinel },
            ])
            const server = { users: { 'a@b.com': { role: 1 }, 'c@d.com': { role: 2 } } }
            const result = applyEntries(server, entries) as {
                users: Record<string, unknown>
            }
            expect(result.users['a@b.com']).toBeUndefined()
            expect(result.users['c@d.com']).toEqual({ role: 2 })
        })

        it('preserves arrays and Firestore value types verbatim at their path', () => {
            const ts = Timestamp.fromMillis(1000)
            const geo = new GeoPoint(1, 2)
            const entries = flattenDiffToFieldPaths({
                tags: ['a', 'b'],
                meta: { createdAt: ts, where: geo },
            })
            expect(entries).toEqual([
                { segments: ['tags'], value: ['a', 'b'] },
                { segments: ['meta', 'createdAt'], value: ts },
                { segments: ['meta', 'where'], value: geo },
            ])
        })

        it('writes a FieldValue sentinel and a plain primitive in the same diff', () => {
            const sentinel = serverTimestamp()
            const entries = flattenDiffToFieldPaths({
                updatedAt: sentinel,
                title: 'hello',
            })
            expect(entries).toEqual([
                { segments: ['updatedAt'], value: sentinel },
                { segments: ['title'], value: 'hello' },
            ])
        })

        it('writes nested dot-free keys correctly', () => {
            const entries = flattenDiffToFieldPaths({
                building: { floors: 5 },
                name: 'Test',
            })
            const result = applyEntries({ building: { height: 9 } }, entries) as {
                building: { floors?: number; height?: number }
                name?: string
            }
            expect(result.building.floors).toBe(5)
            expect(result.building.height).toBe(9)
            expect(result.name).toBe('Test')
        })

        it('returns no entries for an empty diff', () => {
            expect(flattenDiffToFieldPaths({})).toEqual([])
        })
    })

    describe('unflattenDiff', () => {
        it('unflattens dot notation to nested object', () => {
            const flat = { 'building.floors': 5, 'building.height': 100, 'name': 'Test' }
            const nested = unflattenDiff(flat)
            expect(nested).toEqual({
                building: { floors: 5, height: 100 },
                name: 'Test',
            })
        })
    })

    describe('diffContainsPath', () => {
        it('finds existing paths', () => {
            const diff = { building: { floors: 5 }, name: 'Test' }
            expect(diffContainsPath(diff, 'name')).toBe(true)
            expect(diffContainsPath(diff, 'building')).toBe(true)
            expect(diffContainsPath(diff, 'building.floors')).toBe(true)
        })

        it('returns false for missing paths', () => {
            const diff = { building: { floors: 5 }, name: 'Test' }
            expect(diffContainsPath(diff, 'building.height')).toBe(false)
            expect(diffContainsPath(diff, 'other')).toBe(false)
        })
    })

    describe('extractDiffValue', () => {
        it('extracts values at paths', () => {
            const diff = { building: { floors: 5, height: 100 }, name: 'Test' }
            expect(extractDiffValue(diff, 'name')).toBe('Test')
            expect(extractDiffValue(diff, 'building.floors')).toBe(5)
            expect(extractDiffValue(diff, 'building')).toEqual({ floors: 5, height: 100 })
        })

        it('returns undefined for missing paths', () => {
            const diff = { building: { floors: 5 } }
            expect(extractDiffValue(diff, 'building.height')).toBeUndefined()
            expect(extractDiffValue(diff, 'other')).toBeUndefined()
        })
    })

    describe('createDiffAtPath', () => {
        it('creates nested diff from path', () => {
            expect(createDiffAtPath('name', 'Test')).toEqual({ name: 'Test' })
            expect(createDiffAtPath('building.floors', 5)).toEqual({
                building: { floors: 5 },
            })
            expect(createDiffAtPath('building.config.enabled', true)).toEqual({
                building: { config: { enabled: true } },
            })
        })
    })

    describe('computeUndoDiff', () => {
        it('computes the reverse diff', () => {
            const startState = { name: 'Foo', count: 5 }
            const diff = { name: 'Bar' }
            const undoDiff = computeUndoDiff(startState, diff)
            expect(undoDiff).toEqual({ name: 'Foo' })
        })

        it('applying undo diff restores original state', () => {
            const startState = { name: 'Foo', count: 5 }
            const diff = { name: 'Bar', count: 10 }
            const endState = applyDiff(startState, diff)
            const undoDiff = computeUndoDiff(startState, diff)
            const restored = applyDiff(endState, undoDiff)
            expect(restored).toEqual(startState)
        })
    })

    // serverTimestamp() must survive the local pipeline unchanged so Firestore
    // can expand it on the server. If the sentinel were replaced with the
    // client clock — or destroyed by deepClone — the server would never get to
    // stamp its own time.
    describe('serverTimestamp() preservation', () => {
        it('applyDiffMutable preserves the sentinel instead of substituting Timestamp.now()', () => {
            // updateState() funnels every user diff through applyDiffMutable.
            // If the sentinel is replaced here, the rest of the pipeline only
            // ever sees a client Timestamp — Firestore never sees serverTimestamp().
            const target: Record<string, unknown> = {}
            const sentinel = serverTimestamp()

            applyDiffMutable(target, { updatedAt: sentinel })

            expect(target.updatedAt).toBe(sentinel)
        })

        it('deepClone preserves the sentinel', () => {
            // setData() calls deepClone on the user's payload. deepClone
            // currently iterates the sentinel's own keys and produces a
            // plain object with no .isEqual method, so downstream sentinel
            // detection misses it and setDoc writes garbage at that field.
            const sentinel = serverTimestamp()
            const cloned = deepClone({ updatedAt: sentinel })

            expect(cloned.updatedAt).toBe(sentinel)
        })

        it('the diff shipped to updateDoc still contains the sentinel', () => {
            // Mirrors what sync() does after `handle.update({ updatedAt: serverTimestamp() })`:
            //   1. updateState clones currentData and folds in the user's diff.
            //   2. sync computes diff(syncState, localState) and ships it.
            // The diff must contain the sentinel — not a client Timestamp.
            const syncState = { name: 'doc', updatedAt: Timestamp.fromMillis(1000) }
            const localState = deepClone(syncState)
            const sentinel = serverTimestamp()

            applyDiffMutable(localState, { updatedAt: sentinel })
            const diff = computeDiff(syncState, localState) as Record<string, unknown>

            expect(diff.updatedAt).toBe(sentinel)
        })

        it('flattenDiff carries the sentinel through to a dotted key', () => {
            // Final hop before updateDoc — the diff is flattened to dot
            // notation. The sentinel must arrive at the right dotted
            // path so Firestore can expand it on the server.
            const sentinel = serverTimestamp()
            const flat = flattenDiff({ meta: { updatedAt: sentinel } })

            expect(flat['meta.updatedAt']).toBe(sentinel)
        })
    })

    // Pins H3: identical-by-value Timestamps used to fall into the
    // primitive `!==` branch of computeDiff because deepClone returned a
    // fresh instance, so every unrelated edit re-wrote every Timestamp
    // field. Now compared via `.isEqual` at the leaf.
    describe('Timestamp diff suppression (H3)', () => {
        it('does not produce a diff when both sides hold an equal Timestamp', () => {
            const ts = Timestamp.fromMillis(1000)
            const from = { name: 'a', createdAt: ts }
            const to = { name: 'a', createdAt: Timestamp.fromMillis(1000) }

            expect(computeDiff(from, to)).toEqual({})
        })

        it('does include changed Timestamps in the diff', () => {
            const from = { createdAt: Timestamp.fromMillis(1000) }
            const to = { createdAt: Timestamp.fromMillis(2000) }
            const diff = computeDiff(from, to) as Record<string, unknown>

            expect(diff.createdAt).toBe(to.createdAt)
        })

        it('does not re-write the Timestamp when an unrelated field changes', () => {
            // The shape that would waste writes: clone the doc, edit one
            // field, send to sync. The Timestamp in the clone is a different
            // reference but the same value, and must not end up in the diff.
            const syncState = { name: 'old', createdAt: Timestamp.fromMillis(1000) }
            const localState = deepClone(syncState)
            localState.name = 'new'

            const diff = computeDiff(syncState, localState) as Record<string, unknown>

            expect(diff).toEqual({ name: 'new' })
            expect('createdAt' in diff).toBe(false)
        })
    })

    // Firestore stores a Date as a Timestamp of the same instant.
    describe('Date and Timestamp', () => {
        const millis = Date.UTC(2026, 0, 1) + 123
        const date = new Date(millis)
        const timestamp = Timestamp.fromMillis(millis)
        const oneNanosecondLater = new Timestamp(
            timestamp.seconds,
            timestamp.nanoseconds + 1
        )

        it.each([
            ['Timestamp', timestamp],
            ['Date', new Date(millis)],
        ])('compares a Date with an equal %s as equal', (_, same) => {
            for (const [a, b] of [
                [date, same],
                [same, date],
            ]) {
                expect(isDeepEqual(a, b)).toBe(true)
                expect(isDeepEqual({ m: [a] }, { m: [b] })).toBe(true)
                expect(valuesEqualForNoOp({ m: [a] }, { m: [b] })).toBe(true)
                expect(
                    computeDiff({ at: a, m: { at: a } }, { at: b, m: { at: b } })
                ).toEqual({})
            }
        })

        it.each([
            ['a Timestamp one nanosecond later', oneNanosecondLater],
            ['a Date one millisecond later', new Date(millis + 1)],
            ['the same number', millis],
            ['null', null],
            ['undefined', undefined],
            ['an empty map', {}],
            ['a serverTimestamp()', serverTimestamp()],
            ['an invalid Date', new Date(NaN)],
        ])('compares a Date with %s as different', (_, other) => {
            for (const [a, b] of [
                [date, other],
                [other, date],
            ]) {
                expect(isDeepEqual(a, b)).toBe(false)
                expect(valuesEqualForNoOp(a, b)).toBe(false)
            }
            expect(computeDiff({ at: other }, { at: date })).toEqual({
                at: date,
            })
        })

        it('compares a Date before 1970', () => {
            const old = new Date(-1)
            expect(isDeepEqual(old, Timestamp.fromDate(old))).toBe(true)
            expect(isDeepEqual(old, Timestamp.fromMillis(1))).toBe(false)
        })

        it('keeps the stored Timestamp when an equal Date is applied', () => {
            const state = { at: timestamp, list: [timestamp] }
            expect(applyDiff(state, { at: date, list: [date] })).toBe(state)
            expect(applyDiff({ at: oneNanosecondLater }, { at: date })).toEqual({
                at: date,
            })
        })

        it('tells a render the Date became a Timestamp', () => {
            expect(valuesEqualForRender([date], [timestamp])).toBe(false)
            expect(valuesEqualForRender([date], [new Date(millis)])).toBe(true)
            expect(replaceEqualDeep({ at: date }, { at: timestamp }).at).toBe(
                timestamp
            )
        })

        it.each([
            ['Date', (ms: number) => new Date(ms)],
            ['Timestamp', (ms: number) => Timestamp.fromMillis(ms)],
        ])(
            'takes back a rejected %s only where the view shows it',
            (_, form) => {
                const before = { at: Timestamp.fromMillis(1000) }
                const after = { at: form(2000) }
                const shown = { at: Timestamp.fromMillis(2000) }
                const other = { at: Timestamp.fromMillis(3000) }
                expect(revertChange(shown, before, after, true)).toEqual(before)
                expect(revertChange(other, before, after, true)).toEqual(other)
            }
        )

        it('clones a Date as a Date', () => {
            const source = { at: date, list: [date] }
            const clone = deepClone(source)
            expect(clone).toEqual(source)
            expect(clone.at).not.toBe(date)
            expect(replaceEqualDeep(source, clone)).toBe(source)
            expect(mergeDiffs<FirestoreObject>(source, { name: 'b' })).toEqual({
                ...source,
                name: 'b',
            })
        })
    })

    // Non-Timestamp Firestore value types (DocumentReference, GeoPoint, Bytes,
    // VectorValue) must survive deepClone: deepClone must not walk their own
    // keys and strip the prototype, or the first user edit on a doc holding
    // such a field would fail the write or store nonsense. GeoPoint is the
    // proxy for the types that isFirestoreOpaque recognizes by `.isEqual`. A
    // modular DocumentReference has none; document-reference.test.ts covers it.
    describe('Firestore value types', () => {
        it('deepClone returns GeoPoint by reference instead of stripping its prototype', () => {
            const pt = new GeoPoint(40.7, -74.0)
            const cloned = deepClone({ home: pt })

            expect(cloned.home).toBe(pt)
            expect(cloned.home).toBeInstanceOf(GeoPoint)
        })

        it('does not produce a diff when both sides hold an equal GeoPoint', () => {
            const from = { home: new GeoPoint(40.7, -74.0) }
            const to = { home: new GeoPoint(40.7, -74.0) }

            expect(computeDiff(from, to)).toEqual({})
        })

        it('includes a changed GeoPoint in the diff', () => {
            const from = { home: new GeoPoint(40.7, -74.0) }
            const to = { home: new GeoPoint(48.8, 2.3) }
            const diff = computeDiff(from, to) as Record<string, unknown>

            expect(diff.home).toBe(to.home)
        })
    })

    // VectorValue.isEqual and Bytes.isEqual read the argument's private fields
    // without a type check, so they throw when compared with a value of another
    // Firestore type. Every helper must compare across types without a crash.
    describe('Firestore value types with unguarded isEqual', () => {
        const cases = [
            ['VectorValue', () => vector([1, 2, 3]), () => vector([4, 5, 6])],
            [
                'Bytes',
                () => Bytes.fromUint8Array(new Uint8Array([1, 2])),
                () => Bytes.fromUint8Array(new Uint8Array([3, 4])),
            ],
        ] as const
        const others = [
            serverTimestamp(),
            deleteField(),
            Timestamp.fromMillis(0),
            new GeoPoint(1, 2),
            vector([1, 2, 3]),
            Bytes.fromUint8Array(new Uint8Array([1, 2])),
        ]

        describe.each(cases)('%s', (_, make, makeOther) => {
            it('is not taken for a serverTimestamp() sentinel', () => {
                const overrides = new Map<string, unknown>()
                const state = { embedding: make(), nested: { embedding: make() } }

                expect(collectServerTimestampPaths(state).size).toBe(0)
                reconcileDisplayOverrides(state, overrides)
                expect(overrides.size).toBe(0)
            })

            it('compares equal to an equal value of the same type', () => {
                expect(isDeepEqual(make(), make())).toBe(true)
                expect(valuesEqualForNoOp(make(), make())).toBe(true)
                expect(isDeepEqual(make(), makeOther())).toBe(false)
            })

            it('compares unequal to every other Firestore type without a throw', () => {
                const proto = Object.getPrototypeOf(make())
                for (const other of others) {
                    if (Object.getPrototypeOf(other) === proto) continue
                    expect(isDeepEqual(make(), other)).toBe(false)
                    expect(isDeepEqual(other, make())).toBe(false)
                    expect(valuesEqualForNoOp(make(), other)).toBe(false)
                    expect(valuesEqualForNoOp(other, make())).toBe(false)
                }
            })

            it('computeDiff emits the new value when the type changes', () => {
                const to: Record<string, unknown> = { field: make() }
                expect(computeDiff({ field: Timestamp.fromMillis(0) }, to)).toEqual(to)
                expect(computeDiff({ field: make() }, to)).toEqual({})
                const back = { field: serverTimestamp() }
                expect(
                    (computeDiff({ field: make() }, back) as Record<string, unknown>).field
                ).toBe(back.field)
            })

            it('applyDiff stores the value and does not treat it as deleteField()', () => {
                const value = make()
                const start: Record<string, unknown> = { a: 1 }
                expect(applyDiff(start, { field: value })).toEqual({ a: 1, field: value })
            })

            it('replaceEqualDeep keeps the previous instance only when equal', () => {
                const prev = make()
                expect(replaceEqualDeep(prev, make())).toBe(prev)
                const next = Timestamp.fromMillis(0)
                expect(replaceEqualDeep(prev, next)).toBe(next)
                const sentinel = serverTimestamp()
                expect(replaceEqualDeep(sentinel, prev)).toBe(prev)
            })

            it('dropCommittedSentinels keeps an edit that differs in type', () => {
                const edits = { field: make() }
                dropCommittedSentinels(edits, { field: serverTimestamp() })
                expect('field' in edits).toBe(true)
            })
        })
    })

    // Pins H5: mergeDiffs called deepClone on `first`, which used to
    // walk a sentinel's own keys and produce a plain object that no
    // longer registered as a sentinel anywhere downstream. Now opaque
    // values pass through by reference.
    describe('mergeDiffs sentinel preservation (H5)', () => {
        it('preserves a serverTimestamp() sentinel from the first diff', () => {
            const sentinel = serverTimestamp()
            const merged = mergeDiffs(
                { updatedAt: sentinel, name: 'a' },
                { name: 'b' }
            ) as Record<string, unknown>

            expect(merged.updatedAt).toBe(sentinel)
            expect(merged.name).toBe('b')
        })

        it('preserves a serverTimestamp() sentinel from the second diff', () => {
            const sentinel = serverTimestamp()
            const merged = mergeDiffs(
                { name: 'a' },
                { updatedAt: sentinel }
            ) as Record<string, unknown>

            expect(merged.updatedAt).toBe(sentinel)
        })
    })

    // Display overrides power the optimistic-UI side of serverTimestamp()
    // handling. Sentinels stay in localState (so the write is correct), but the
    // merged view substitutes a frozen Timestamp at each sentinel path so
    // consumers always see a renderable value during the in-flight window.
    describe('displayOverrides helpers', () => {
        describe('collectServerTimestampPaths', () => {
            it('finds sentinels at the top level', () => {
                const paths = collectServerTimestampPaths({
                    name: 'x',
                    updatedAt: serverTimestamp(),
                })
                expect([...paths]).toEqual([JSON.stringify(['updatedAt'])])
            })

            it('finds sentinels nested in plain objects', () => {
                const paths = collectServerTimestampPaths({
                    name: 'x',
                    meta: { updatedAt: serverTimestamp(), revision: 5 },
                })
                expect([...paths]).toEqual([JSON.stringify(['meta', 'updatedAt'])])
            })

            it('ignores non-serverTimestamp sentinels and value types', () => {
                const paths = collectServerTimestampPaths({
                    createdAt: Timestamp.fromMillis(1000),
                    home: new GeoPoint(0, 0),
                    // deleteField is structural — applyDiffMutable removes the
                    // key before reconcile runs, so it shouldn't show up here
                    // in practice. But the collect helper is defensive.
                })
                expect(paths.size).toBe(0)
            })

            it('returns empty for null / undefined input', () => {
                expect(collectServerTimestampPaths(null).size).toBe(0)
                expect(collectServerTimestampPaths(undefined).size).toBe(0)
            })
        })

        it('keeps colliding dotted and nested paths independent through overwrite and ack', () => {
            const sentinel = serverTimestamp()
            const local = {
                'a.b': sentinel,
                a: { b: sentinel },
                m: { 'a.b': sentinel },
                'm.a': { b: sentinel },
            }
            const overrides = new Map<string, unknown>()
            let tick = 1000
            const now = () => Timestamp.fromMillis(tick++)
            reconcileDisplayOverrides(local, overrides, now)
            expect(overrides.size).toBe(4)
            const displayed = applyOverridesAtPaths(local, overrides)
            expect(displayed['a.b']).toEqual(Timestamp.fromMillis(1000))
            expect(displayed.a.b).toEqual(Timestamp.fromMillis(1001))
            expect(displayed.m['a.b']).toEqual(Timestamp.fromMillis(1002))
            expect(displayed['m.a'].b).toEqual(Timestamp.fromMillis(1003))
            expect(local['a.b']).toBe(sentinel)
            expect(local.a.b).toBe(sentinel)

            const overwritten = { ...local, 'a.b': 'explicit' }
            reconcileDisplayOverrides(overwritten, overrides, now)
            expect(overrides.size).toBe(3)
            const next = applyOverridesAtPaths(overwritten, overrides)
            expect(next['a.b']).toBe('explicit')
            expect(next.a.b).toBe(displayed.a.b)
            expect(next.m['a.b']).toBe(displayed.m['a.b'])
            expect(next['m.a'].b).toBe(displayed['m.a'].b)

            reconcileDisplayOverrides(undefined, overrides, now)
            expect(overrides.size).toBe(0)
            reconcileDisplayOverrides(local, overrides, now)
            expect(applyOverridesAtPaths(local, overrides)['a.b']).toEqual(
                Timestamp.fromMillis(1004)
            )
        })

        it('round-trips empty segments, dots, quotes, and backslashes', () => {
            const key = 'a."b\\c'
            const local = { '': { [key]: serverTimestamp() } }
            const overrides = new Map<string, unknown>()
            const ts = Timestamp.fromMillis(1000)
            reconcileDisplayOverrides(local, overrides, () => ts)
            expect(applyOverridesAtPaths(local, overrides)).toEqual({
                '': { [key]: ts },
            })
        })

        describe('reconcileDisplayOverrides', () => {
            it('captures a frozen Timestamp on first sighting', () => {
                const overrides = new Map<string, unknown>()
                let tick = 1000
                const now = () => Timestamp.fromMillis(tick++)

                reconcileDisplayOverrides(
                    { updatedAt: serverTimestamp() },
                    overrides,
                    now
                )
                expect(overrides.get(JSON.stringify(['updatedAt']))).toEqual(
                    Timestamp.fromMillis(1000)
                )
            })

            it('does not advance the captured value on subsequent reconciles', () => {
                // This is the whole point of the frozen-at-first-sighting
                // design: subsequent reads must not see a Timestamp that
                // crept forward to the current clock.
                const overrides = new Map<string, unknown>()
                let tick = 1000
                const now = () => Timestamp.fromMillis(tick++)

                const localState = { updatedAt: serverTimestamp() }
                reconcileDisplayOverrides(localState, overrides, now)
                reconcileDisplayOverrides(localState, overrides, now)
                reconcileDisplayOverrides(localState, overrides, now)

                expect(overrides.get(JSON.stringify(['updatedAt']))).toEqual(
                    Timestamp.fromMillis(1000)
                )
            })

            it('drops overrides for paths whose sentinel was overwritten', () => {
                const overrides = new Map<string, unknown>()
                const now = () => Timestamp.fromMillis(1000)

                // First mutation: sentinel arrives.
                reconcileDisplayOverrides(
                    { updatedAt: serverTimestamp() },
                    overrides,
                    now
                )
                expect(overrides.has(JSON.stringify(['updatedAt']))).toBe(true)

                // User overwrites with an explicit value.
                reconcileDisplayOverrides(
                    { updatedAt: Timestamp.fromMillis(5000) },
                    overrides,
                    now
                )
                expect(overrides.has(JSON.stringify(['updatedAt']))).toBe(false)
            })

            it('clears every override when localState becomes empty (snapshot ack)', () => {
                const overrides = new Map<string, unknown>()
                reconcileDisplayOverrides(
                    {
                        updatedAt: serverTimestamp(),
                        meta: { lastSeen: serverTimestamp() },
                    },
                    overrides
                )
                expect(overrides.size).toBe(2)

                // localState cleared by snapshot ack.
                reconcileDisplayOverrides(undefined, overrides)
                expect(overrides.size).toBe(0)
            })
        })

        describe('applyOverridesAtPaths', () => {
            it('returns the input unchanged when the override map is empty', () => {
                const merged = { name: 'x', updatedAt: Timestamp.fromMillis(1000) }
                const result = applyOverridesAtPaths(merged, new Map())

                expect(result).toBe(merged)
            })

            it('substitutes a top-level override', () => {
                const ts = Timestamp.fromMillis(5000)
                const overrides = new Map<string, unknown>([
                    [JSON.stringify(['updatedAt']), ts],
                ])
                const result = applyOverridesAtPaths(
                    { name: 'x', updatedAt: serverTimestamp() },
                    overrides
                )

                expect(result.updatedAt).toBe(ts)
                expect(result.name).toBe('x')
            })

            it('substitutes a nested override without clobbering siblings', () => {
                const ts = Timestamp.fromMillis(5000)
                const overrides = new Map<string, unknown>([
                    [JSON.stringify(['meta', 'updatedAt']), ts],
                ])
                const result = applyOverridesAtPaths(
                    {
                        name: 'x',
                        meta: { updatedAt: serverTimestamp(), revision: 5 },
                    },
                    overrides
                )

                expect(result).toEqual({
                    name: 'x',
                    meta: { updatedAt: ts, revision: 5 },
                })
            })

            it('does not mutate the input merged object', () => {
                const original = {
                    name: 'x',
                    updatedAt: serverTimestamp(),
                }
                const ts = Timestamp.fromMillis(5000)
                const overrides = new Map<string, unknown>([
                    [JSON.stringify(['updatedAt']), ts],
                ])

                applyOverridesAtPaths(original, overrides)

                // The original still holds the sentinel — overrides are
                // a render-time concern only.
                expect(original.updatedAt).not.toBe(ts)
            })

            it('copies only the objects on an override path', () => {
                const ts = Timestamp.fromMillis(5000)
                const merged = {
                    a: { meta: { updatedAt: serverTimestamp() }, x: { y: 1 } },
                    b: { z: 2 },
                }
                const result = applyOverridesAtPaths(
                    merged,
                    new Map<string, unknown>([
                        [JSON.stringify(['a', 'meta', 'updatedAt']), ts],
                    ])
                )

                expect(result.a.meta.updatedAt).toBe(ts)
                expect(result.a.x).toBe(merged.a.x)
                expect(result.b).toBe(merged.b)
            })
        })
    })
})
