import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest'

vi.mock('firebase/firestore', async () => {
    const actual =
        await vi.importActual<typeof import('firebase/firestore')>(
            'firebase/firestore'
        )
    const { buildFirestoreMock } = await import('./test-harness')
    return buildFirestoreMock(actual as unknown as Record<string, unknown>)
})

import { createHarness, type Harness } from './test-harness'
import {
    createSnapshotQueue,
    installTaskQueue,
    openModel,
    runAllTasks,
    uninstallTaskQueue,
    type Data,
} from './snapshot-model'
import { createCollectionSubscription } from '../core/collection'
import { createStore, type FirestateStore } from '../core/store'
import { defineCollection } from '../registry/schema'

// A missing document in a snapshot can be our own delete, which the user may
// have undone since, or another client's delete, which wins. Each test is the
// exact order of events. See snapshot-model.ts for the steps.

let h: Harness
let store: FirestateStore
let stop: () => void

beforeEach(() => {
    installTaskQueue()
    vi.clearAllMocks()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    store = createStore({ firestore: {} as never, autosave: 0 })
    h = createHarness()
})

afterEach(() => {
    stop()
    vi.restoreAllMocks()
    uninstallTaskQueue()
})

const saved = (value: string) => ({
    view: value,
    server: value,
    isSynced: true,
    hasError: false,
})

describe.each(['document', 'collection'] as const)('%s', (kind) => {
    const open = () => {
        const model = openModel(kind, store, h)
        stop = model.stop
        return model
    }

    describe('our own delete', () => {
        it('does not send an undone delete again after it was rejected', async () => {
            const t = open()
            t.remove()
            expect(await t.save()).toBe('delete')
            await t.reject()
            await t.undo()
            expect(await t.save()).toBeUndefined()

            t.deliver('-')
            expect(t.state().view).toBe('A0')
            t.deliver('A0')
            expect(t.state()).toMatchObject({ view: 'A0', isSynced: true })
            expect(await t.save()).toBeUndefined()
            expect(await t.finish()).toEqual(saved('A0'))
        })

        it('keeps an unsaved undo when the snapshot of the delete arrives', async () => {
            const t = open()
            t.edit({ f: 'B' })
            await t.save()
            t.remove()
            await t.save()
            await t.undo()
            t.deliver('B0')
            t.deliver('-')
            expect(t.state()).toMatchObject({ view: 'B0', isSynced: false })
            expect(await t.save()).toBe('set B0')
            expect(await t.finish()).toEqual(saved('B0'))
        })

        it('keeps the undo of an edit and a delete that are both in flight', async () => {
            const t = open()
            t.edit({ f: 'B' })
            await t.save()
            t.remove()
            await t.save()
            await t.undo()
            await t.undo()
            t.deliver('B0')
            t.deliver('-')
            expect(t.state()).toMatchObject({ view: 'A0', isSynced: false })
            expect(await t.save()).toBe('set A0')
            expect(await t.finish()).toEqual(saved('A0'))
        })

        it('keeps the undo of a second delete', async () => {
            const t = open()
            t.remove()
            await t.save()
            t.deliver('-')
            await t.undo()
            expect(await t.save()).toBe('set A0')
            t.remove()
            expect(await t.save()).toBe('delete')
            await t.undo()
            await t.accept()
            t.deliver('A0')
            t.deliver('-')
            expect(t.state()).toMatchObject({ view: 'A0', isSynced: false })
            expect(await t.save()).toBe('set A0')
            expect(await t.finish()).toEqual(saved('A0'))
        })

        it('keeps a restored document on screen, so it can be deleted again', async () => {
            const t = open()
            t.remove()
            await t.save()
            await t.undo()
            t.edit({ f: 'B' })
            expect(await t.save()).toBe('set B0')
            t.deliver('-')
            expect(t.state()).toMatchObject({ view: 'B0', isSynced: false })
            t.remove()
            expect(await t.save()).toBe('delete')
            t.deliver('B0')
            expect(t.state().view).toBe('-')
            expect(await t.finish()).toEqual(saved('-'))
        })

        it('restores the whole document over an older snapshot', async () => {
            const t = open()
            t.edit({ g: 1 })
            await t.save()
            await t.undo()
            t.remove()
            await t.save()
            await t.undo()
            t.deliver('A1')
            expect(t.state()).toMatchObject({ view: 'A0', isSynced: false })
            t.deliver('-')
            expect(t.state().view).toBe('A0')
            expect(await t.finish()).toEqual(saved('A0'))
        })

        it("restores a document with another client's later change", async () => {
            const t = open()
            t.edit({ f: 'B' })
            await t.save()
            await t.remoteEdit({ g: 7 })
            t.remove()
            await t.save()
            await t.undo()
            for (const [shown, view] of [
                ['B0', 'B0'],
                ['B7', 'B7'],
                ['-', 'B7'],
            ] as const) {
                t.deliver(shown)
                expect(t.state().view).toBe(view)
            }
            expect(await t.finish()).toEqual(saved('B7'))
        })

        it('keeps the undo of a delete and of an edit made before it', async () => {
            const t = open()
            t.edit({ g: 1 })
            await t.save()
            await t.reject()
            t.remove()
            await t.save()
            t.deliver('A1')
            t.deliver('A0')
            await t.undo()
            await t.undo()
            t.deliver('-')
            expect(t.state()).toMatchObject({ view: 'A0', isSynced: false })
            expect(await t.finish()).toEqual(saved('A0'))
        })
    })

    describe("another client's delete", () => {
        it('wins over an edit in flight and an unsaved undo of it', async () => {
            const t = open()
            t.edit({ f: 'B' })
            await t.save()
            t.deliver('B0')
            await t.remoteDelete()
            await t.undo()
            t.deliver('-')
            expect(t.state()).toMatchObject({ view: '-', isSynced: true })
            expect(await t.save()).toBeUndefined()
            expect(await t.finish()).toMatchObject({ view: '-', server: '-' })
        })

        it.each(['before', 'after'])(
            'wins when our rejected delete was undone and edited %s its snapshot',
            async (order) => {
                const t = open()
                await t.remoteDelete()
                t.remove()
                await t.save()
                if (order === 'after') t.deliver('-')
                await t.undo()
                await t.reject()
                t.edit({ f: 'B' })
                await t.save()
                if (order === 'before') t.deliver('-')
                t.runTimers()
                expect(t.state().view).toBe('-')
                expect(await t.finish()).toMatchObject({
                    view: '-',
                    server: '-',
                    isSynced: true,
                })
            }
        )

        it('wins after the undo of a rejected delete was saved', async () => {
            const t = open()
            t.remove()
            await t.save()
            await t.reject()
            await t.undo()
            expect(await t.save()).toBeUndefined()
            await t.remoteDelete()
            for (const shown of ['-', 'A0', '-']) t.deliver(shown)
            expect(t.state()).toMatchObject({ view: '-', isSynced: true })
            expect(await t.finish()).toMatchObject({ view: '-', server: '-' })
        })

        it('wins over the undo of our own later delete', async () => {
            const t = open()
            await t.remoteDelete()
            t.remove()
            await t.save()
            await t.undo()
            t.edit({ f: 'B' })
            t.deliver('-')
            expect(t.state()).toMatchObject({ view: '-', isSynced: true })
            expect(await t.save()).toBeUndefined()
            expect(await t.finish()).toMatchObject({ view: '-', server: '-' })
        })

        it('settles our own delete of the same document', async () => {
            const t = open()
            await t.remoteDelete()
            t.remove()
            await t.save()
            t.deliver('-')
            await t.accept()
            t.runTimers()
            expect(t.state()).toEqual({
                view: '-',
                isSynced: true,
                hasError: false,
            })
        })
    })
})

it('settles the delete of a restored document that was never created', async () => {
    const t = openModel('document', store, h)
    stop = t.stop
    t.remove()
    await t.save()
    t.deliver('-')
    await t.accept()
    await t.undo()
    t.remove()
    await t.save()
    expect(await t.finish()).toEqual(saved('-'))
})

describe('a collection batch with a delete and another document', () => {
    const A: Data = { f: 'A', g: 0 }
    const B: Data = { f: 'B', g: 0 }
    const flush = async () => {
        for (let i = 0; i < 5; i++) await h.flushMicrotasks()
    }
    const open = () => {
        const sub = createCollectionSubscription({
            store,
            definition: defineCollection<Data>({ path: 'docs' }),
            onPushUndo: (undo, redo) => store.undoManager.push({ undo, redo }),
        })
        stop = sub.stop
        sub.load()
        h.fireCollectionSnapshot({ X: A, Y: A })
        const save = async () => {
            void sub.sync()
            await flush()
        }
        const snapshots = createSnapshotQueue(h.fireCollectionSnapshot)
        const deliver = (docs: Record<string, Data>) => {
            snapshots.raise(docs)
            snapshots.deliverNext()
        }
        return { sub, save, deliver, snapshots }
    }

    it('creates a document again when the rejected batch repeated its delete', async () => {
        const { sub, save, deliver } = open()
        sub.getHandle().remove('Y')
        await save()
        // Another client deletes X, so the next batch fails.
        sub.getHandle().update({ X: { f: 'B' } })
        await save()
        await store.undoManager.undo()
        await store.undoManager.undo()
        deliver({ X: A })
        deliver({})
        h.resolveNextCommit()
        await flush()
        h.rejectNextCommit('not-found')
        await flush()
        expect(sub.getState().data).toMatchObject({ Y: A })

        await save()
        expect(h.pendingCommits().at(-1)?.ops).toMatchObject([
            { type: 'set', ref: { id: 'Y' }, data: A },
        ])
    })

    it('keeps an undo when a later batch repeats the rejected delete', async () => {
        const { sub, save, snapshots } = open()
        sub.getHandle().remove('Y')
        await save()
        snapshots.raise({ X: A })
        sub.getHandle().update({ X: { f: 'B' } })
        await save()
        expect(h.pendingCommits().at(-1)?.ops).toMatchObject([
            { type: 'update', ref: { id: 'X' } },
            { type: 'delete', ref: { id: 'Y' } },
        ])
        snapshots.raise({ X: B })
        snapshots.deliverNext()
        h.rejectNextCommit('permission-denied')
        await flush()
        h.resolveNextCommit()
        await flush()
        await store.undoManager.undo()
        await store.undoManager.undo()
        snapshots.deliverNext()
        expect(sub.getState().data).toMatchObject({ X: A, Y: A })
        expect(sub.getState().isSynced).toBe(false)
    })

    it('creates a document that was added again after a rejected delete', async () => {
        const { sub, save, deliver } = open()
        sub.getHandle().remove('Y')
        await save()
        deliver({ X: A })
        // Another client deleted Y first, so no rollback follows.
        h.rejectNextCommit('permission-denied')
        await flush()
        sub.getHandle().add('Y', B)
        runAllTasks()
        expect(sub.getState().data).toMatchObject({ Y: B })
        await save()
        expect(h.pendingCommits().at(-1)?.ops).toMatchObject([
            { type: 'set', ref: { id: 'Y' }, data: B },
        ])
    })

    it('follows a rollback of only one document', async () => {
        const { sub, save, deliver } = open()
        sub.getHandle().update({ X: { f: 'B' } })
        sub.getHandle().remove('Y')
        await save()
        deliver({ X: B })
        h.rejectNextCommit('not-found')
        await flush()
        // Y was already gone, so the rollback changes only X.
        deliver({ X: A })
        expect(sub.getState().data).toMatchObject({ X: B })
        expect(sub.getState().isSynced).toBe(false)
        expect(sub.getState().error).toBeDefined()
    })
})

it('takes a rejected edit back although a late snapshot shows it', async () => {
    const t = openModel('collection', store, h)
    stop = t.stop
    t.edit({ g: 1 })
    await t.save()
    t.edit({ f: 'B' })
    await t.save()
    await t.accept()
    await t.reject()
    t.edit({ f: 'A' })
    await t.save()
    for (const shown of ['A1', 'B1', 'A1']) {
        t.deliver(shown)
        expect(t.state().view).toBe('A1')
    }
    expect(await t.finish()).toEqual(saved('A1'))
})
