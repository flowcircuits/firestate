import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('firebase/firestore', async () => {
    const actual = await vi.importActual('firebase/firestore')
    const { buildFirestoreMock } = await import('./test-harness')
    return buildFirestoreMock(actual as Record<string, unknown>)
})

import { FieldPath, serverTimestamp, Timestamp } from 'firebase/firestore'
import { createCollectionSubscription } from '../core/collection'
import { createStore } from '../core/store'
import { defineCollection } from '../registry/schema'
import { createHarness } from './test-harness'

interface Item {
    id?: string
    name?: string
    remote?: number
    updatedAt?: unknown
}

// Include every inherited name, especially the legacy __proto__ setter.
describe.each(Object.getOwnPropertyNames(Object.prototype))(
    'document ID %s',
    (id) => {
        let h: ReturnType<typeof createHarness>
        let sub: ReturnType<typeof createCollectionSubscription<Item>>
        let store: ReturnType<typeof createStore>
        const snapshot = (data?: Item) =>
            h.fireCollectionSnapshotPerDoc(data ? { [id]: { data } } : {})
        const expectDoc = (data: Item) => {
            const record = sub.getHandle().data
            expect(Object.hasOwn(record, id)).toBe(true)
            expect(record[id]).toEqual({ ...data, id })
            expect(Object.getPrototypeOf(record)).toBe(Object.prototype)
        }
        const expectMissing = () =>
            expect(Object.hasOwn(sub.getHandle().data, id)).toBe(false)
        const commit = async (type: 'set' | 'update' | 'delete') => {
            const pending = sub.sync()
            const ops = h.pendingCommits()[0]?.ops
            expect(ops).toHaveLength(1)
            expect(ops![0]).toMatchObject({ type, ref: { id } })
            h.resolveNextCommit()
            await pending
            return ops![0]!
        }

        beforeEach(() => {
            h = createHarness()
            store = createStore({ firestore: {} as never, autosave: 0 })
            sub = createCollectionSubscription({
                store,
                definition: defineCollection<Item>({ path: 'items' }),
                onPushUndo: (undo, redo) =>
                    store.undoManager.push({ undo, redo }),
            })
            sub.load()
        })
        afterEach(() => sub.stop())

        it('creates with set, edits with update, and removes with delete', async () => {
            snapshot()
            expect(sub.getHandle().add(id, { name: 'new' })).toBe(id)
            expectDoc({ name: 'new' })
            expect((await commit('set')).data).toEqual({ id, name: 'new' })
            snapshot({ name: 'new' })
            expect(sub.getState().isSynced).toBe(true)

            sub.getHandle().update({ [id]: { name: 'edited' } })
            expectDoc({ name: 'edited' })
            expect((await commit('update')).fieldArgs).toEqual([
                new FieldPath('name'),
                'edited',
            ])
            snapshot({ name: 'edited' })
            expect(sub.getState().isSynced).toBe(true)

            sub.getHandle().remove(id)
            expectMissing()
            await commit('delete')
            snapshot()
            expectMissing()
            expect(sub.getState().isSynced).toBe(true)
        })

        it('ignores removing an absent inherited name', async () => {
            snapshot()
            const before = sub.getHandle()
            sub.getHandle().remove(id)
            expect(sub.getHandle()).toBe(before)
            expect(store.undoManager.canUndo).toBe(false)
            await sub.sync()
            expect(h.commitCount()).toBe(0)
        })

        it('honors remote deletes even with pending edits', async () => {
            snapshot({ name: 'old' })
            sub.getHandle().update({ [id]: { name: 'pending' } })
            snapshot()
            expectMissing()
            expect(sub.getState().isSynced).toBe(true)
            await sub.sync()
            expect(h.commitCount()).toBe(0)
        })

        it('rebases fields and preserves identity across equal snapshots', async () => {
            snapshot({ name: 'old', remote: 1 })
            sub.getHandle().update({ [id]: { name: 'local' } })
            snapshot({ name: 'old', remote: 2 })
            expectDoc({ name: 'local', remote: 2 })
            const before = sub.getHandle().data[id]
            snapshot({ name: 'old', remote: 2 })
            expect(sub.getHandle().data[id]).toBe(before)
            expect((await commit('update')).fieldArgs).toEqual([
                new FieldPath('name'),
                'local',
            ])
        })

        it('keeps a genuine local create across snapshots', async () => {
            snapshot()
            sub.getHandle().add(id, { name: 'local' })
            snapshot()
            expectDoc({ name: 'local' })
            await commit('set')
        })

        it('undoes and redoes additions, edits and removals', async () => {
            snapshot()
            sub.getHandle().add(id, { name: 'new' })
            await store.undoManager.undo()
            expectMissing()
            await store.undoManager.redo()
            expectDoc({ name: 'new' })
            await commit('set')
            snapshot({ name: 'new' })

            sub.getHandle().update({ [id]: { name: 'edited' } })
            await store.undoManager.undo()
            expectDoc({ name: 'new' })
            await store.undoManager.redo()
            expectDoc({ name: 'edited' })

            sub.getHandle().remove(id)
            expectMissing()
            await store.undoManager.undo()
            expectDoc({ name: 'edited' })
            await store.undoManager.redo()
            expectMissing()
            await commit('delete')
        })

        it('creates via update and restores a committed deletion via undo', async () => {
            snapshot()
            sub.getHandle().update({ [id]: { name: 'new' } })
            expectDoc({ name: 'new' })
            await commit('set')
            snapshot({ name: 'new' })
            sub.getHandle().remove(id)
            await commit('delete')
            snapshot()
            await store.undoManager.undo()
            expectDoc({ name: 'new' })
            await commit('set')
            snapshot({ name: 'new' })
            await store.undoManager.redo()
            expectMissing()
            await commit('delete')
        })

        it('honors remote deletes without local edits', () => {
            snapshot({ name: 'remote' })
            expectDoc({ name: 'remote' })
            snapshot()
            expectMissing()
            expect(sub.getState().isSynced).toBe(true)
        })

        it('converges committed sentinels without changing the record prototype', async () => {
            snapshot()
            sub.getHandle().add(id, { updatedAt: serverTimestamp() })
            expect(sub.getHandle().data[id]?.updatedAt).toBeInstanceOf(
                Timestamp
            )
            await commit('set')
            const resolved = Timestamp.fromMillis(1234)
            snapshot({ updatedAt: resolved })
            expectDoc({ updatedAt: resolved })
            expect(sub.getState().isSynced).toBe(true)
            await sub.sync()
            expect(h.commitCount()).toBe(1)
        })
    }
)
