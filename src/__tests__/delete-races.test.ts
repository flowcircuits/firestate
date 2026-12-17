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
    createFirestoreModel,
    installAppTimers,
    openModel,
    uninstallAppTimers,
    type Data,
    type Docs,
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
    installAppTimers()
    vi.clearAllMocks()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    store = createStore({ firestore: {} as never, autosave: 0 })
    h = createHarness()
})

afterEach(() => {
    stop()
    vi.restoreAllMocks()
    uninstallAppTimers()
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

        it('keeps the undo when Firestore delivers nothing for a long time', async () => {
            const t = open()
            t.hold()
            t.remove()
            await t.save()
            t.runAppTimers()
            await t.undo()
            await t.release()
            t.runAppTimers()
            await t.accept()
            t.runAppTimers()
            expect(t.state()).toMatchObject({ view: 'A0', isSynced: false })
            t.deliver('-')
            expect(t.state()).toMatchObject({ view: 'A0', isSynced: false })
            expect(await t.save()).toBe('set A0')
            expect(await t.finish()).toEqual(saved('A0'))
        })

        it('waits for a delayed rollback of a rejected delete', async () => {
            const t = open()
            t.remove()
            await t.save()
            t.deliver('-')
            await t.reject()
            await t.undo()
            t.runAppTimers()
            t.edit({ f: 'B' })
            t.runAppTimers()
            expect(t.state()).toMatchObject({ view: 'B0', isSynced: false })
            t.deliver('A0')
            expect(t.state()).toMatchObject({ view: 'B0', isSynced: false })
            expect(await t.save()).toMatchObject({ f: 'B' })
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
            // Who deleted the document is not known yet, so this waits.
            expect(await t.save()).toBeUndefined()
            t.deliver('-')
            expect(t.state()).toMatchObject({ view: 'B0', isSynced: false })
            expect(await t.save()).toBe('set B0')
            t.remove()
            expect(await t.save()).toBe('delete')
            t.deliver('B0')
            expect(t.state().view).toBe('-')
            expect(await t.finish()).toEqual(saved('-'))
        })

        it('still saves the undo when it stops before the snapshot', async () => {
            const t = open()
            t.remove()
            await t.save()
            await t.undo()
            // Who deleted the document is not known yet, so this waits.
            expect(await t.save()).toBeUndefined()
            t.stop()
            await t.settle()
            expect(h.commitCount()).toBe(2)
            expect(t.server()).toBe('A0')
        })

        it('saves an edit of the undo that was made before it stops', async () => {
            const t = open()
            t.hold()
            t.remove()
            await t.save()
            await t.undo()
            expect(await t.save()).toBeUndefined()
            t.edit({ f: 'B' })
            t.stop()
            t.runAppTimers()
            expect(t.isListening()).toBe(true)
            await t.release()
            await t.settle()
            expect(h.commitCount()).toBe(2)
            expect(t.server()).toBe('B0')
            expect(t.isListening()).toBe(false)
        })

        it('saves the undo when it stops and the delete is rejected later', async () => {
            const t = open()
            t.hold()
            t.remove()
            await t.save()
            await t.undo()
            await t.save()
            t.stop()
            await t.release()
            await t.reject()
            await t.settle()
            expect(t.server()).toBe('A0')
            expect(t.isListening()).toBe(false)
        })

        it.each(['before', 'after'])(
            'reports a change after stop() once it starts again %s it is detached',
            async (when) => {
                const t = open()
                await t.remoteEdit({ g: 7 })
                t.remove()
                await t.save()
                await t.undo()
                const views = t.watch()
                t.stop()
                t.deliver('A7')
                if (when === 'after') await t.settle()
                expect(views).toEqual([])
                expect(t.isListening()).toBe(when === 'before')
                t.load()
                expect(views).toEqual(['A7'])
                expect(store.isSynced).toBe(false)
            }
        )

        it('keeps a redo of the delete that was saved before it stops', async () => {
            const t = open()
            t.remove()
            await t.save()
            await t.undo()
            await t.save()
            await t.redo()
            await t.save()
            t.stop()
            await t.settle()
            expect(t.server()).toBe('-')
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
                t.deliverAll()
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

        it('wins when Firestore runs it after the app timers of our delete', async () => {
            const t = open()
            t.hold()
            await t.remoteDelete()
            t.remove()
            await t.save()
            t.runAppTimers()
            await t.undo()
            await t.release()
            t.runAppTimers()
            t.deliver('-')
            expect(t.state()).toMatchObject({ view: '-', isSynced: true })
            expect(await t.save()).toBeUndefined()
            expect(await t.finish()).toMatchObject({ view: '-', server: '-' })
        })

        it('wins when our rejected delete was undone and it arrives late', async () => {
            const t = open()
            t.hold()
            await t.remoteDelete()
            t.remove()
            await t.save()
            await t.undo()
            await t.release()
            await t.reject()
            t.runAppTimers()
            // Not delivered yet, so the undo still stands.
            expect(t.state()).toMatchObject({ view: 'A0', isSynced: false })
            t.deliverAll()
            expect(t.state().view).toBe('-')
            expect(await t.finish()).toMatchObject({ view: '-', server: '-' })
        })

        describe('that was queued first, when the last subscriber leaves', () => {
            const stopDuringSave = async () => {
                const t = open()
                t.hold()
                await t.remoteDelete()
                t.remove()
                await t.save()
                await t.undo()
                expect(await t.save()).toBeUndefined()
                return t
            }

            it('wins over the save of the undo', async () => {
                const t = await stopDuringSave()
                t.stop()
                t.runAppTimers()
                await t.release()
                await t.settle()
                expect(h.commitCount()).toBe(1)
                expect(t.server()).toBe('-')
                expect(t.isListening()).toBe(false)
            })

            it('wins when our delete is rejected before its snapshot', async () => {
                const t = await stopDuringSave()
                t.edit({ f: 'B' })
                t.stop()
                await t.release()
                await t.reject()
                await t.settle()
                expect(h.commitCount()).toBe(1)
                expect(t.server()).toBe('-')
                expect(t.isListening()).toBe(false)
            })

            it('wins over an undo and a save made after that', async () => {
                const t = open()
                t.hold()
                await t.remoteDelete()
                t.remove()
                await t.save()
                t.stop()
                await t.undo()
                await t.save()
                await t.release()
                await t.settle()
                expect(h.commitCount()).toBe(1)
                expect(t.server()).toBe('-')
            })

            it('does not win over an explicit creation', async () => {
                const t = open()
                t.hold()
                await t.remoteDelete()
                t.remove()
                await t.save()
                t.create({ f: 'N', g: 1 })
                await t.save()
                t.stop()
                await t.release()
                await t.settle()
                expect(t.server()).toBe('N1')
                expect(t.isListening()).toBe(false)
            })

            it('wins when the subscription starts again', async () => {
                const t = await stopDuringSave()
                t.stop()
                t.load()
                await t.release()
                await t.settle()
                expect(t.state()).toMatchObject({ view: '-', isSynced: true })
                expect(t.server()).toBe('-')
                expect(t.isListening()).toBe(true)
            })
        })

        it('does not remove a document that the user creates after it', async () => {
            const t = open()
            t.hold()
            await t.remoteDelete()
            t.remove()
            await t.save()
            t.create({ f: 'N', g: 1 })
            t.runAppTimers()
            await t.release()
            await t.reject()
            t.deliverAll()
            expect(t.state()).toMatchObject({ view: 'N1', isSynced: false })
            expect(await t.save()).toBe('set N1')
            expect(await t.finish()).toEqual(saved('N1'))
        })

        it('wins over the saved undo of a rejected delete and an edit of it', async () => {
            const t = open()
            t.hold()
            await t.remoteDelete()
            t.remove()
            await t.save()
            await t.undo()
            await t.release()
            await t.reject()
            t.edit({ f: 'B' })
            // An update does not create the document again, setDoc would.
            expect(await t.save()).toEqual({ f: 'B' })
            expect(await t.finish()).toMatchObject({ view: '-', server: '-' })
        })

        it('wins over an edit of a restored document that is not shown yet', async () => {
            const t = open()
            t.remove()
            await t.save()
            await t.undo()
            t.deliver('-')
            await t.accept()
            expect(await t.save()).toBe('set A0')
            await t.accept()
            await t.remoteDelete()
            t.edit({ f: 'B' })
            expect(await t.save()).toEqual({ f: 'B' })
            expect(await t.finish()).toMatchObject({ view: '-', server: '-' })
        })

        it('settles our own delete of the same document', async () => {
            const t = open()
            await t.remoteDelete()
            t.remove()
            await t.save()
            t.deliver('-')
            await t.accept()
            t.deliverAll()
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
    const open = () => {
        const sub = createCollectionSubscription({
            store,
            definition: defineCollection<Data>({ path: 'docs' }),
            onPushUndo: (undo, redo) => store.undoManager.push({ undo, redo }),
        })
        stop = sub.stop
        sub.load()
        const fire = (docs: Docs) => h.fireCollectionSnapshot(docs)
        const initial = { X: { ...A }, Y: { ...A } }
        const model = createFirestoreModel(h, initial, fire)
        fire(initial)
        const run = async () => {
            await model.flush()
            await model.runOperations()
        }
        return {
            sub,
            model,
            save: async () => {
                void sub.sync()
                await run()
            },
            accept: () => (model.accept(), run()),
            reject: () => (model.reject(), run()),
            changeRemotely: (id: string, diff: Partial<Data>) => {
                model.remote((docs) => ({
                    ...docs,
                    [id]: { ...docs[id], ...diff },
                }))
                return run()
            },
            deleteRemotely: (id: string) => {
                model.remote((docs) => {
                    const { [id]: _, ...rest } = docs
                    return rest
                })
                return run()
            },
            data: () => {
                const { data } = sub.getState()
                return Object.fromEntries(
                    Object.entries(data).map(([id, { f, g }]) => [id, { f, g }])
                )
            },
            lastWrite: () => h.pendingCommits().at(-1)?.ops,
        }
    }

    it('creates a document again when the rejected batch repeated its delete', async () => {
        const t = open()
        t.sub.getHandle().remove('Y')
        await t.save()
        await t.deleteRemotely('X')
        t.sub.getHandle().update({ X: { f: 'B' } })
        await t.save()
        await store.undoManager.undo()
        await store.undoManager.undo()
        await t.accept()
        await t.accept()
        while (t.model.hasDeliveries()) t.model.deliver()
        expect(t.data()).toEqual({ Y: A })

        await t.save()
        expect(t.lastWrite()).toMatchObject([
            { type: 'set', ref: { id: 'Y' }, data: A },
        ])
    })

    it('keeps an undo when a later batch repeats the rejected delete', async () => {
        const t = open()
        t.sub.getHandle().remove('Y')
        await t.save()
        t.sub.getHandle().update({ X: { f: 'B' } })
        await t.save()
        expect(t.lastWrite()).toMatchObject([
            { type: 'update', ref: { id: 'X' } },
            { type: 'delete', ref: { id: 'Y' } },
        ])
        t.model.deliverSnapshot()
        await t.reject()
        await t.accept()
        await store.undoManager.undo()
        await store.undoManager.undo()
        while (t.model.hasDeliveries()) t.model.deliver()
        expect(t.data()).toEqual({ X: A, Y: A })
        expect(t.sub.getState().isSynced).toBe(false)
    })

    it('keeps an undone delete that still hides its document after it was rejected', async () => {
        const t = open()
        t.sub.getHandle().remove('X')
        await t.save()
        await t.changeRemotely('Y', { g: 7 })
        await t.reject()
        await store.undoManager.undo()
        // Our delete, and then the change of Y while the delete still shows.
        t.model.deliverSnapshot()
        t.model.deliverSnapshot()
        expect(t.data()).toEqual({ X: A, Y: { ...A, g: 7 } })
        while (t.model.hasDeliveries()) t.model.deliver()
        expect(t.data()).toEqual({ X: A, Y: { ...A, g: 7 } })
        expect(t.sub.getState().isSynced).toBe(true)
    })

    it("follows another client's delete before two rejected batches with the same delete", async () => {
        const t = open()
        await t.deleteRemotely('Y')
        t.sub.getHandle().remove('Y')
        await t.save()
        t.sub.getHandle().update({ X: { f: 'B' } })
        await t.save()
        await store.undoManager.undo()
        await store.undoManager.undo()
        await t.reject()
        await t.reject()
        while (t.model.hasDeliveries()) t.model.deliver()
        expect(t.data()).toEqual({ X: A })
        await t.save()
        expect(t.lastWrite()).toBeUndefined()
    })

    it("keeps another client's new document when it stops during a save", async () => {
        const t = open()
        await t.changeRemotely('Z', A)
        t.sub.getHandle().remove('X')
        await t.save()
        await store.undoManager.undo()
        await t.save()
        t.model.deliverSnapshot()
        expect(t.data()).toEqual({ X: A, Y: A, Z: A })
        t.sub.stop()
        await t.model.settle()
        expect(t.model.server()).toMatchObject({ X: A, Y: A, Z: A })
    })

    it('restores only our own delete when it stops during the save', async () => {
        const t = open()
        await t.deleteRemotely('Y')
        t.sub.getHandle().remove('X')
        t.sub.getHandle().remove('Y')
        await t.save()
        await store.undoManager.undo()
        await store.undoManager.undo()
        await t.save()
        await t.changeRemotely('Z', A)
        t.sub.stop()
        await t.model.settle()
        expect(Object.keys(t.model.server()).sort()).toEqual(['X', 'Z'])
    })

    it('follows a rollback of only one document', async () => {
        const t = open()
        await t.deleteRemotely('Y')
        t.sub.getHandle().update({ X: { f: 'B' } })
        t.sub.getHandle().remove('Y')
        await t.save()
        await t.reject()
        while (t.model.hasDeliveries()) t.model.deliver()
        expect(t.data()).toEqual({ X: B })
        expect(t.sub.getState().isSynced).toBe(false)
        expect(t.sub.getState().error).toBeDefined()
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

describe.each(['document', 'collection'] as const)('%s retry', (kind) => {
    const open = () => {
        const model = openModel(kind, store, h)
        stop = model.stop
        return model
    }

    it('keeps the edit when its first rollback arrives after the retry was accepted', async () => {
        const t = open()
        t.edit({ f: 'B' })
        await t.save()
        await t.remoteEdit({ g: 7 })
        await t.reject()
        t.deliver('B0')
        t.deliver('B7')
        await t.save()
        await t.accept()
        expect(t.state().view).toBe('B7')
        t.deliver('A7')
        expect(t.state()).toMatchObject({ view: 'B7' })
        expect(await t.finish()).toEqual(saved('B7'))
    })

    it('keeps the edit that an accepted save repeats after a rejected one', async () => {
        const t = open()
        t.edit({ f: 'B' })
        await t.save()
        t.edit({ g: 1 })
        await t.save()
        t.deliver('B0')
        await t.reject()
        t.edit({ f: 'B', g: 2 })
        await t.save()
        await t.reject()
        await t.accept()
        t.deliverAll()
        expect(t.state()).toMatchObject({ view: 'B2' })
        expect(await t.finish()).toEqual(saved('B2'))
    })
})
