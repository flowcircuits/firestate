import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('firebase/firestore', async () => {
    const actual =
        await vi.importActual<typeof import('firebase/firestore')>(
            'firebase/firestore'
        )
    const { buildFirestoreMock } = await import('./test-harness')
    return buildFirestoreMock(actual as unknown as Record<string, unknown>)
})

import { createHarness, type Harness } from './test-harness'
import { createCollectionSubscription } from '../core/collection'
import { createDocumentSubscription } from '../core/document'
import { createStore, type FirestateStore } from '../core/store'
import { defineCollection, defineDocument } from '../registry/schema'
import type { UpdateOptions } from '../types'

type Item = { name: string; v?: number }
let h: Harness
let store: FirestateStore
let stops: Array<() => void>

beforeEach(() => {
    vi.clearAllMocks()
    h = createHarness()
    store = createStore({ firestore: {} as never, autosave: 0 })
    stops = []
})

afterEach(() => {
    stops.forEach((stop) => stop())
})

const push = (undo: () => void, redo: () => void, options?: UpdateOptions) =>
    store.undoManager.push({ undo, redo, groupId: options?.undoGroupId })

const makeCollection = () => {
    const sub = createCollectionSubscription({
        store,
        definition: defineCollection<Item>({ path: 'items' }),
        onPushUndo: push,
    })
    sub.load()
    stops.push(sub.stop)
    return sub
}

const makeDocument = () => {
    const sub = createDocumentSubscription({
        store,
        definition: defineDocument<Item>({ collection: 'items', id: 'X' }),
        onPushUndo: push,
    })
    sub.load()
    stops.push(sub.stop)
    return sub
}

const syncAndResolve = async (sub: { sync: () => Promise<void> }) => {
    const pending = sub.sync()
    await h.flushMicrotasks()
    while (h.pendingCommits().length) h.resolveNextCommit()
    await pending
}

describe('field undo/redo after a remote delete', () => {
    for (const operation of ['undo', 'redo'] as const) {
        it(`collection ${operation} does not restore or write the deleted document`, async () => {
            const sub = makeCollection()
            h.fireCollectionSnapshot({
                X: { name: 'X', v: 1 },
                Y: { name: 'Y' },
            })
            sub.getHandle().update({ X: { v: 2 } })
            if (operation === 'redo') await store.undoManager.undo()
            h.fireCollectionSnapshot({ Y: { name: 'Y' } })

            await store.undoManager[operation]()
            expect(sub.getState().data.X).toBeUndefined()
            await syncAndResolve(sub)
            expect(h.commitCount()).toBe(0)
            await store.undoManager[operation === 'undo' ? 'redo' : 'undo']()
            expect(sub.getState().data.X).toBeUndefined()
            await syncAndResolve(sub)
            expect(h.commitCount()).toBe(0)
        })

        for (const synced of [false, true]) {
            it(`document ${operation} ignores remote deletion (${synced ? 'synced' : 'pending'} edit)`, async () => {
                const sub = makeDocument()
                h.fireDocConfirmed({ name: 'X', v: 1 })
                sub.getHandle().update({ v: 2 })
                if (operation === 'redo') await store.undoManager.undo()
                if (synced) {
                    await syncAndResolve(sub)
                    h.fireDocConfirmed({
                        name: 'X',
                        v: operation === 'undo' ? 2 : 1,
                    })
                }
                const commits = h.commitCount()
                h.fireDocConfirmed(null)

                await store.undoManager[operation]()
                expect(sub.getState().data).toBeUndefined()
                await syncAndResolve(sub)
                expect(h.commitCount()).toBe(commits)
            })
        }
    }

    for (const grouped of [false, true]) {
        it(`keeps surviving document edits in a ${grouped ? 'group' : 'multi-document entry'}`, async () => {
            const sub = makeCollection()
            h.fireCollectionSnapshot({
                X: { name: 'X', v: 1 },
                Y: { name: 'Y', v: 1 },
            })
            if (grouped) {
                sub.getHandle().update({ X: { v: 2 } }, { undoGroupId: 'edit' })
                sub.getHandle().update({ Y: { v: 2 } }, { undoGroupId: 'edit' })
            } else {
                sub.getHandle().update({ X: { v: 2 }, Y: { v: 2 } })
            }
            h.fireCollectionSnapshot({ Y: { name: 'Y', v: 2 } })
            await store.undoManager.undo()
            expect(sub.getState().data.X).toBeUndefined()
            expect(sub.getState().data.Y?.v).toBe(1)
            const pending = sub.sync()
            await h.flushMicrotasks()
            expect(h.pendingCommits()[0]?.ops).toEqual([
                expect.objectContaining({
                    type: 'update',
                    ref: expect.objectContaining({ id: 'Y' }),
                }),
            ])
            h.resolveNextCommit()
            await pending
            h.fireCollectionSnapshot({ Y: { name: 'Y', v: 1 } })

            await store.undoManager.redo()
            expect(sub.getState().data.X).toBeUndefined()
            expect(sub.getState().data.Y?.v).toBe(2)
            const redo = sub.sync()
            await h.flushMicrotasks()
            expect(h.pendingCommits()[0]?.ops).toEqual([
                expect.objectContaining({
                    type: 'update',
                    ref: expect.objectContaining({ id: 'Y' }),
                }),
            ])
            h.resolveNextCommit()
            await redo
        })
    }
})

describe('intentional creation and restoration', () => {
    it('can undo and redo edits to a local-only collection document', async () => {
        const sub = makeCollection()
        h.fireCollectionSnapshot({})
        sub.getHandle().add('X', { name: 'X', v: 1 })
        sub.getHandle().update({ X: { v: 2 } })
        await store.undoManager.undo()
        expect(sub.getState().data.X?.v).toBe(1)
        await store.undoManager.redo()
        expect(sub.getState().data.X?.v).toBe(2)
    })

    it('replays a grouped field edit after restoring a locally deleted document', async () => {
        const sub = makeCollection()
        h.fireCollectionSnapshot({ X: { name: 'X', v: 1 } })
        sub.getHandle().update({ X: { v: 2 } }, { undoGroupId: 'edit-delete' })
        sub.getHandle().remove('X', { undoGroupId: 'edit-delete' })
        await syncAndResolve(sub)
        h.fireCollectionSnapshot({})

        await store.undoManager.undo()
        expect(sub.getState().data.X?.v).toBe(1)
        await store.undoManager.redo()
        expect(sub.getState().data.X).toBeUndefined()
    })

    it('collection delete undo restores even after the delete is confirmed', async () => {
        const sub = makeCollection()
        h.fireCollectionSnapshot({ X: { name: 'X', v: 1 } })
        sub.getHandle().remove('X')
        await syncAndResolve(sub)
        h.fireCollectionSnapshot({})
        await store.undoManager.undo()
        expect(sub.getState().data.X).toEqual({ id: 'X', name: 'X', v: 1 })
        const pending = sub.sync()
        await h.flushMicrotasks()
        expect(h.pendingCommits()[0]?.ops?.[0]?.type).toBe('set')
        h.resolveNextCommit()
        await pending
    })

    for (const inflight of [false, true]) {
        it(`preserves an explicit document set across a missing snapshot (${inflight ? 'inflight' : 'pending'})`, async () => {
            const sub = makeDocument()
            h.fireDocConfirmed({ name: 'X', v: 1 })
            sub.getHandle().set({ name: 'replacement', v: 2 })
            const pending = inflight ? sub.sync() : undefined
            await h.flushMicrotasks()
            h.fireDocConfirmed(null)
            expect(sub.getState().data).toEqual({ name: 'replacement', v: 2 })
            if (pending) {
                h.resolveNextCommit()
                await pending
            }
            await syncAndResolve(sub)
        })
    }

    it('can undo and redo edits to a local-only document', async () => {
        const sub = makeDocument()
        h.fireDocConfirmed(null)
        sub.getHandle().set({ name: 'X', v: 1 })
        sub.getHandle().update({ v: 2 })
        h.fireDocConfirmed(null)
        await store.undoManager.undo()
        expect(sub.getState().data?.v).toBe(1)
        await store.undoManager.redo()
        expect(sub.getState().data?.v).toBe(2)
    })

    it('document delete undo restores even after the delete is confirmed', async () => {
        const sub = makeDocument()
        h.fireDocConfirmed({ name: 'X', v: 1 })
        sub.getHandle().delete()
        await syncAndResolve(sub)
        h.fireDocConfirmed(null)
        await store.undoManager.undo()
        expect(sub.getState().data).toEqual({ name: 'X', v: 1 })
        const pending = sub.sync()
        await h.flushMicrotasks()
        expect(h.pendingCommits()[0]?.kind).toBe('set')
        h.resolveNextCommit()
        await pending
    })
})
