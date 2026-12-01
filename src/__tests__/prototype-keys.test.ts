import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('firebase/firestore', async () => {
    const actual =
        await vi.importActual<typeof import('firebase/firestore')>(
            'firebase/firestore'
        )
    const { buildFirestoreMock } = await import('./test-harness')
    return buildFirestoreMock(actual as unknown as Record<string, unknown>)
})

import { deleteField, FieldPath } from 'firebase/firestore'
import { createHarness } from './test-harness'
import { createDocumentSubscription } from '../core/document'
import { createCollectionSubscription } from '../core/collection'
import { defineDocument, defineCollection } from '../registry/schema'
import { createStore } from '../core/store'

interface Data {
    m: Record<string, number>
}
const keys = Object.getOwnPropertyNames(Object.prototype)

describe.each([
    'document set',
    'document update',
    'collection update',
] as const)('%s prototype map keys', (mode) => {
    let h: ReturnType<typeof createHarness>
    beforeEach(() => {
        vi.clearAllMocks()
        h = createHarness()
    })

    it.each(keys)('removes, restores, adds and changes %s', async (key) => {
        const store = createStore({ firestore: {} as never, autosave: 0 })
        let undo!: () => void
        let redo!: () => void
        const onPushUndo = (u: () => void, r: () => void) => {
            undo = u
            redo = r
        }
        const doc =
            mode !== 'collection update'
                ? createDocumentSubscription({
                      store,
                      definition: defineDocument<Data>({
                          collection: 'items',
                          id: 'one',
                      }),
                      collectionPath: 'items',
                      docId: 'one',
                      onPushUndo,
                  })
                : undefined
        const coll =
            mode === 'collection update'
                ? createCollectionSubscription({
                      store,
                      definition: defineCollection<Data>({ path: 'items' }),
                      collectionPath: 'items',
                      onPushUndo,
                  })
                : undefined
        const sub = (doc ?? coll)!
        const confirm = (m: Data['m']) => {
            if (doc) h.fireDocConfirmed({ m })
            else h.fireCollectionSnapshot({ one: { m } })
        }
        const data = () =>
            doc ? doc.getHandle().data!.m : coll!.getHandle().data.one!.m
        const write = (value: number | ReturnType<typeof deleteField>) => {
            if (mode === 'document set')
                doc!
                    .getHandle()
                    .set({
                        m:
                            typeof value === 'number'
                                ? { k: 2, [key]: value }
                                : { k: 2 },
                    })
            else if (doc) doc.getHandle().update({ m: { [key]: value } })
            else coll!.getHandle().update({ one: { m: { [key]: value } } })
        }
        const sync = async (value: number | ReturnType<typeof deleteField>) => {
            const pending = sub.sync()
            await h.flushMicrotasks()
            expect(h.pendingCommits()).toHaveLength(1)
            const commit = h.pendingCommits()[0]!
            if (coll) {
                expect(commit.ops).toHaveLength(1)
                expect(commit.ops![0]!.type).toBe('update')
            } else
                expect(commit.kind).toBe(
                    mode === 'document set' ? 'set' : 'update'
                )
            if (mode === 'document set') {
                // set() intentionally replaces the whole document, without sentinels.
                expect(commit.data).toEqual({
                    m:
                        typeof value === 'number'
                            ? { k: 2, [key]: value }
                            : { k: 2 },
                })
            } else {
                const args = coll
                    ? commit.ops![0]!.fieldArgs!
                    : commit.fieldArgs!
                expect(args).toHaveLength(2)
                expect(
                    (args[0] as FieldPath).isEqual(new FieldPath('m', key))
                ).toBe(true)
                expect(args[1]).toEqual(value)
            }
            h.resolveNextCommit()
            await pending
            confirm(
                typeof value === 'number' ? { k: 2, [key]: value } : { k: 2 }
            )
        }
        sub.load()
        try {
            confirm({ k: 2, [key]: 1 })
            write(deleteField())
            // A snapshot before sync must not reintroduce the removed key.
            confirm({ k: 2, [key]: 1 })
            expect(Object.hasOwn(data(), key)).toBe(false)
            expect(data()).toEqual({ k: 2 })
            await sync(deleteField())
            undo()
            expect(data()).toEqual({ k: 2, [key]: 1 })
            await sync(1)
            redo()
            expect(Object.hasOwn(data(), key)).toBe(false)
            await sync(deleteField())
            write(3)
            expect(data()).toEqual({ k: 2, [key]: 3 })
            await sync(3)
            write(4)
            expect(data()).toEqual({ k: 2, [key]: 4 })
            await sync(4)
        } finally {
            sub.stop()
        }
    })
})
