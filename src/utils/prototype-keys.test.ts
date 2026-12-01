import { describe, it, expect } from 'vitest'
import { deleteField, serverTimestamp } from 'firebase/firestore'
import {
    computeDiff,
    applyDiff,
    applyDiffMutable,
    isDeepEqual,
    deepClone,
    mergeDiffs,
    flattenDiff,
    flattenDiffToFieldPaths,
    unflattenDiff,
    diffContainsPath,
    extractDiffValue,
    createDiffAtPath,
    computeUndoDiff,
    replaceEqualDeep,
    valuesEqualForNoOp,
} from './diff'

// Computed keys create own data properties, even for __proto__ (an object
// literal's bare __proto__: value syntax would instead change its prototype).
describe.each(Object.getOwnPropertyNames(Object.prototype))(
    'own map key %s',
    (key) => {
        it('diffs additions, changes, removal and explicit undefined', () => {
            const before = { m: { k: 2, [key]: 1 } }
            const after = { m: { k: 2 } }
            expect(computeDiff(before, after)).toEqual({
                m: { [key]: deleteField() },
            })
            expect(computeDiff(after, before)).toEqual({ m: { [key]: 1 } })
            expect(computeDiff(before, { m: { k: 2, [key]: 3 } })).toEqual({
                m: { [key]: 3 },
            })
            expect(
                computeDiff(before, { m: { k: 2, [key]: undefined } })
            ).toEqual({ m: { [key]: deleteField() } })
        })

        it.each(
            [1, null, [1, 2], { child: 1 }, serverTimestamp()].map((value) => ({
                value,
            }))
        )('applies, clones and undoes value %j', ({ value }) => {
            const before = { m: { k: 2 } }
            const diff = { m: { [key]: value } }
            const after = { m: { k: 2, [key]: value } }
            expect(computeDiff(before, after)).toEqual(diff)
            const applied = applyDiff(before, diff)
            expect(applied).toEqual(after)
            expect(Object.hasOwn(applied.m, key)).toBe(true)
            expect(Object.getPrototypeOf(applied.m)).toBe(Object.prototype)
            const cloned = deepClone(after)
            expect(cloned).toEqual(after)
            expect(Object.hasOwn(cloned.m, key)).toBe(true)
            expect(Object.getPrototypeOf(cloned.m)).toBe(Object.prototype)
            const mutable = deepClone(before)
            applyDiffMutable(mutable, diff)
            expect(mutable).toEqual(after)
            expect(Object.getPrototypeOf(mutable.m)).toBe(Object.prototype)
            const undo = computeUndoDiff(before, diff)
            expect(undo).toEqual({ m: { [key]: deleteField() } })
            expect(applyDiff(applied, undo)).toEqual(before)
            applyDiffMutable(mutable, undo)
            expect(mutable).toEqual(before)
            expect(before).toEqual({ m: { k: 2 } })
        })

        it('keeps absent-key deletes as reference no-ops and restores deleted keys', () => {
            const empty = { m: {} }
            const deletion = { m: { [key]: deleteField() } }
            expect(applyDiff(empty, deletion)).toBe(empty)
            const before = { m: { [key]: 1 } }
            const undo = computeUndoDiff(before, deletion)
            expect(undo).toEqual(before)
            expect(applyDiff(applyDiff(before, deletion), undo)).toEqual(before)
        })

        it('uses own keys for strict equality, no-op equality and structural sharing', () => {
            expect(
                isDeepEqual({ [key]: undefined }, { other: undefined })
            ).toBe(false)
            expect(isDeepEqual({ [key]: undefined }, {})).toBe(false)
            expect(valuesEqualForNoOp({ [key]: undefined }, {})).toBe(true)
            expect(valuesEqualForNoOp({}, { [key]: undefined })).toBe(true)
            expect(valuesEqualForNoOp({ [key]: 1 }, {})).toBe(false)
            const next = { [key]: { child: 1 } }
            const shared = replaceEqualDeep({}, next)
            expect(shared).toEqual(next)
            expect(Object.getPrototypeOf(shared)).toBe(Object.prototype)
            expect(replaceEqualDeep(shared, next)).toBe(shared)
            expect(
                Object.hasOwn(replaceEqualDeep({}, { [key]: undefined }), key)
            ).toBe(true)
        })

        it('flattens, unflattens, merges and traverses only own paths', () => {
            const nested = { [key]: { child: 1 } }
            expect(flattenDiffToFieldPaths(nested)).toEqual([
                { segments: [key, 'child'], value: 1 },
            ])
            expect(flattenDiff({ [key]: 1 })).toEqual({ [key]: 1 })
            expect(unflattenDiff(flattenDiff(nested))).toEqual(nested)
            expect(unflattenDiff({ [key]: 1 })).toEqual({ [key]: 1 })
            expect(createDiffAtPath(`${key}.child`, 1)).toEqual(nested)
            expect(createDiffAtPath(key, 1)).toEqual({ [key]: 1 })
            expect(mergeDiffs({}, nested)).toEqual(nested)
            expect(
                mergeDiffs<Record<string, Record<string, number>>>(nested, {
                    [key]: { extra: 2 },
                })
            ).toEqual({ [key]: { child: 1, extra: 2 } })
            expect(diffContainsPath({}, key)).toBe(false)
            expect(extractDiffValue({}, key)).toBeUndefined()
            expect(diffContainsPath(nested, `${key}.child`)).toBe(true)
            expect(extractDiffValue(nested, `${key}.child`)).toBe(1)
            // In particular, unflattening __proto__.child must not mutate this.
            expect(Object.hasOwn(Object.prototype, 'child')).toBe(false)
        })
    }
)
