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
    installTaskQueue,
    openModel,
    runAllTasks,
    uninstallTaskQueue,
    type Data,
} from './snapshot-model'
import { createCollectionSubscription } from '../core/collection'
import { createStore, type FirestateStore } from '../core/store'
import { defineCollection } from '../registry/schema'

// Races between a write's result and its snapshot, in the exact order of events.
// See snapshot-model.ts for the steps.

let h: Harness
let store: FirestateStore
let stop: () => void

beforeEach(() => {
    installTaskQueue()
    vi.clearAllMocks()
    // Rejected writes log their error; the assertions cover the outcome.
    vi.spyOn(console, 'error').mockImplementation(() => {})
    store = createStore({ firestore: {} as never, autosave: 0 })
    h = createHarness()
})

afterEach(() => {
    stop()
    vi.restoreAllMocks()
    uninstallTaskQueue()
})

describe.each(['document', 'collection'] as const)('%s', (kind) => {
    const open = () => {
        const model = openModel(kind, store, h)
        stop = model.stop
        return model
    }

    describe('a write is rejected before its late snapshot', () => {
        it('keeps an edit of two rejected writes while the undo is in flight', async () => {
            const t = open()
            t.edit({ g: 1 })
            await t.save()
            t.edit({ f: 'B' })
            expect(await t.save()).toEqual({ f: 'B', g: 1 })
            t.deliver('A1')
            await t.undo()
            expect(await t.save()).toEqual({ f: 'A' })
            t.deliver('B1')
            await t.reject()
            await t.reject()

            // Raised before the rejections, so it still shows g: 1.
            t.deliver('A1')
            const pending = { view: 'A1', isSynced: false, hasError: true }
            expect(t.state()).toEqual(pending)
            t.deliver('A0')
            expect(t.state()).toEqual(pending)

            expect(await t.save()).toEqual({ g: 1 })
            expect(await t.finish()).toEqual({
                view: 'A1',
                server: 'A1',
                isSynced: true,
                hasError: false,
            })
        })

        it('keeps the edit of the newest write', async () => {
            const t = open()
            t.edit({ f: 'B' })
            await t.save()
            await t.undo()
            await t.accept()
            expect(await t.save()).toEqual({ f: 'A' })
            t.deliver('B0')
            t.edit({ f: 'C' })
            await t.save()
            t.deliver('A0')
            await t.accept()
            await t.reject()

            t.deliver('C0')
            const pending = { view: 'C0', isSynced: false, hasError: true }
            expect(t.state()).toEqual(pending)
            t.deliver('A0')
            expect(t.state()).toEqual(pending)

            expect(await t.save()).toEqual({ f: 'C' })
            expect(await t.finish()).toEqual({
                view: 'C0',
                server: 'C0',
                isSynced: true,
                hasError: false,
            })
        })

        it('keeps the edit of a single write', async () => {
            const t = open()
            t.edit({ f: 'B' })
            await t.save()
            await t.reject()
            t.deliver('B0')
            t.deliver('A0')
            expect(t.state()).toEqual({
                view: 'B0',
                isSynced: false,
                hasError: true,
            })
            expect(await t.save()).toEqual({ f: 'B' })
        })

        it('keeps an unsent undo of two rejected writes', async () => {
            const t = open()
            t.edit({ f: 'B' })
            await t.save()
            t.edit({ f: 'C' })
            await t.save()
            await t.undo()
            await t.reject()
            await t.reject()
            for (const shown of ['B0', 'C0', 'A0']) t.deliver(shown)
            expect(t.state()).toEqual({
                view: 'B0',
                isSynced: false,
                hasError: true,
            })
            expect(await t.save()).toEqual({ f: 'B' })
        })

        it('keeps an undo of a retry that was sent before the rollback', async () => {
            const t = open()
            t.edit({ f: 'B' })
            await t.save()
            await t.reject()
            expect(await t.save()).toEqual({ f: 'B' })
            await t.undo()
            t.deliver('B0')
            expect(await t.save()).toEqual({ f: 'A' })
            t.edit({ f: 'B' })
            expect(await t.save()).toEqual({ f: 'B' })
            await t.undo()
            for (const shown of ['A0', 'B0', 'A0', 'B0']) t.deliver(shown)
            expect(t.state()).toMatchObject({ view: 'A0', isSynced: false })
            expect(await t.finish()).toEqual({
                view: 'A0',
                server: 'A0',
                isSynced: true,
                hasError: false,
            })
        })

        it("keeps the edit when another client's change still shows it", async () => {
            const t = open()
            t.edit({ f: 'B' })
            await t.save()
            t.deliver('B0')
            await t.remoteEdit({ g: 7 })
            await t.reject()
            const pending = { view: 'B7', isSynced: false, hasError: true }
            // Raised before the rejection.
            t.deliver('B7')
            expect(t.state()).toEqual(pending)
            t.deliver('A7')
            expect(t.state()).toEqual(pending)
            expect(await t.save()).toEqual({ f: 'B' })
        })

        it('does not send a rejected edit again when a later save carried it', async () => {
            const t = open()
            t.edit({ g: 1 })
            await t.save()
            t.edit({ f: 'B' })
            await t.save()
            t.deliver('A1')
            t.deliver('B1')
            await t.reject()
            await t.accept()
            await t.remoteEdit({ g: 7 })
            t.deliver('B7')
            expect(t.state()).toMatchObject({ view: 'B7', isSynced: true })
            expect(await t.save()).toBeUndefined()
        })
    })

    describe('an edit returns to the last snapshot before a newer one', () => {
        it('keeps an undo of an accepted save that was not saved', async () => {
            const t = open()
            t.edit({ f: 'B' })
            await t.save()
            await t.accept()
            await t.undo()
            t.deliver('B0')
            expect(t.state()).toEqual({
                view: 'A0',
                isSynced: false,
                hasError: false,
            })
            expect(await t.save()).toEqual({ f: 'A' })
        })

        it.each(['before', 'after'])(
            'saves an undo made %s the server accepts the save',
            async (order) => {
                const t = open()
                t.edit({ f: 'B' })
                await t.save()
                if (order === 'after') await t.accept()
                await t.undo()
                expect(await t.save()).toEqual({ f: 'A' })
                expect(await t.save()).toBeUndefined()
                if (order === 'before') await t.accept()

                t.deliver('B0')
                expect(t.state()).toMatchObject({ view: 'A0', isSynced: false })
                t.deliver('A0')
                expect(t.state()).toMatchObject({ view: 'A0', isSynced: true })
                expect(await t.finish()).toMatchObject({ server: 'A0' })
            }
        )

        it('keeps each later edit after an accepted save', async () => {
            const t = open()
            t.edit({ f: 'B' })
            await t.save()
            await t.accept()
            t.edit({ g: 2 })
            await t.save()
            t.edit({ f: 'A' })
            expect(await t.save()).toEqual({ f: 'A', g: 2 })
            t.deliver('B0')
            expect(t.state()).toMatchObject({ view: 'A2', isSynced: false })
            t.edit({ f: 'B' })
            expect(await t.save()).toMatchObject({ f: 'B' })
            t.deliver('B2')
            t.deliver('A2')
            expect(t.state()).toMatchObject({ view: 'B2', isSynced: false })
            expect(await t.finish()).toEqual({
                view: 'B2',
                server: 'B2',
                isSynced: true,
                hasError: false,
            })
        })

        it('keeps a redo made while the undo is in flight', async () => {
            const t = open()
            t.edit({ f: 'B' })
            await t.save()
            t.edit({ f: 'C' })
            await t.save()
            t.deliver('B0')
            await t.undo()
            t.deliver('C0')
            await t.save()
            await t.redo()
            expect(await t.save()).toEqual({ f: 'C' })
            t.deliver('B0')
            expect(t.state()).toMatchObject({ view: 'C0', isSynced: false })
            t.deliver('C0')
            expect(t.state()).toMatchObject({ view: 'C0', isSynced: true })
            expect(await t.finish()).toMatchObject({ server: 'C0' })
        })

        it("is not confused by another client's change that shows an old value", async () => {
            const t = open()
            t.edit({ f: 'B' })
            await t.save()
            await t.remoteEdit({ g: 4 })
            t.edit({ f: 'C' })
            await t.save()
            t.deliver('B0')
            t.edit({ f: 'B' })
            await t.save()
            await t.undo()
            for (const shown of ['B4', 'C4', 'B4']) t.deliver(shown)
            expect(t.state()).toMatchObject({ view: 'C4', isSynced: false })
            expect(await t.finish()).toMatchObject({ server: 'C4' })
        })
    })
})

it('settles at once when a write moves its document out of the query', async () => {
    const sub = createCollectionSubscription({
        store,
        definition: defineCollection<Data>({ path: 'docs' }),
    })
    stop = sub.stop
    sub.load()
    const Y = { f: 'A', g: 0 }
    h.fireCollectionSnapshot({ X: Y, Y })
    sub.getHandle().update({ X: { f: 'closed' } })
    void sub.sync()
    await h.flushMicrotasks()
    h.fireCollectionSnapshot({ Y })
    expect(sub.getState()).toMatchObject({ isSynced: true, error: undefined })
    expect(Object.keys(sub.getState().data)).toEqual(['Y'])

    h.rejectNextCommit('permission-denied')
    for (let i = 0; i < 5; i++) await h.flushMicrotasks()
    runAllTasks()
    expect(sub.getState().isSynced).toBe(true)
    expect(sub.getState().error).toBeDefined()
})
