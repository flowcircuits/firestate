import {
    vi,
    describe,
    it,
    expect,
    beforeEach,
    afterEach,
    assert,
    onTestFinished,
} from 'vitest'

vi.mock('firebase/firestore', async () => {
    const actual =
        await vi.importActual<typeof import('firebase/firestore')>(
            'firebase/firestore'
        )
    const { buildFirestoreMock } = await import('./test-harness')
    return buildFirestoreMock(actual as unknown as Record<string, unknown>)
})

import { FieldPath } from 'firebase/firestore'
import type { DocumentHandle, CollectionHandle, UpdateOptions } from '../types'
import { createHarness, type Harness } from './test-harness'
import { createCollectionSubscription } from '../core/collection'
import { createDocumentSubscription } from '../core/document'
import { defineCollection, defineDocument } from '../registry/schema'
import { createStore, type FirestateStore } from '../core/store'

interface Data {
    f: string
    remote: number
}

const docDef = defineDocument<Data>({ collection: 'docs', id: 'd1' })
const itemsDef = defineCollection<Data>({ path: 'items' })

let store: FirestateStore
let h: Harness
let stop: () => void

beforeEach(() => {
    vi.clearAllMocks()
    store = createStore({ firestore: {} as never, autosave: 0 })
    h = createHarness()
})

afterEach(() => stop())

const push = (undo: () => void, redo: () => void, options?: UpdateOptions) =>
    store.undoManager.push({ undo, redo, groupId: options?.undoGroupId })

// Fake timers and the default 1000 ms autosave, for one test.
const useAutosave = () => {
    vi.useFakeTimers()
    onTestFinished(() => {
        vi.useRealTimers()
    })
    store = createStore({ firestore: {} as never, autosave: 1000 })
}

const setup = (kind: 'document' | 'collection') => {
    const sub =
        kind === 'document'
            ? createDocumentSubscription({
                  store,
                  definition: docDef,
                  onPushUndo: push,
              })
            : createCollectionSubscription({
                  store,
                  definition: itemsDef,
                  onPushUndo: push,
              })
    stop = sub.stop
    sub.load()
    const snapshot = (data: Data, pending = false) => {
        if (kind === 'document') {
            h.fireDocSnapshot(data, { hasPendingWrites: pending })
        } else {
            h.fireCollectionSnapshot({ X: data }, { hasPendingWrites: pending })
        }
    }
    const update = (f: string) => {
        if (kind === 'document') {
            const handle = sub.getHandle() as DocumentHandle<Data>
            handle.update({ f })
        } else {
            const handle = sub.getHandle() as CollectionHandle<Data>
            handle.update({ X: { f } })
        }
    }
    const data = () => {
        const value = sub.getState().data
        return kind === 'document'
            ? (value as Data)
            : (value as Record<string, Data>).X!
    }
    const expectWrite = (f: string) => {
        const [commit] = h.pendingCommits()
        assert(commit)
        expect(commit.kind).toBe(kind === 'document' ? 'update' : 'batch')
        if (kind === 'collection') expect(commit.ops).toHaveLength(1)
        const args =
            kind === 'document' ? commit.fieldArgs : commit.ops?.[0]?.fieldArgs
        expect(args).toEqual([new FieldPath('f'), f])
    }
    return { sub, snapshot, update, data, expectWrite }
}

describe.each(['document', 'collection'] as const)(
    '%s edits before a write listener echo',
    (kind) => {
        it.each(['A', 'C'])(
            'keeps the newer %s edit dirty and writes it on the next sync',
            async (latest) => {
                const { sub, snapshot, update, data, expectWrite } = setup(kind)

                snapshot({ f: 'A', remote: 0 })
                update('B')
                const first = sub.sync()
                await h.flushMicrotasks()
                expectWrite('B')

                // Returning to A is still a NEW edit, not a no-op against the
                // last confirmed snapshot. The outstanding write contains B.
                update(latest)
                snapshot({ f: 'B', remote: 1 }, true)
                expect(data()).toMatchObject({ f: latest, remote: 1 })
                expect(sub.getState().isSynced).toBe(false)

                h.resolveNextCommit()
                await first
                snapshot({ f: 'B', remote: 1 })
                expect(data().f).toBe(latest)
                expect(sub.getState().isSynced).toBe(false)

                const second = sub.sync()
                await h.flushMicrotasks()
                expectWrite(latest)
                snapshot({ f: latest, remote: 1 }, true)
                h.resolveNextCommit()
                await second
                snapshot({ f: latest, remote: 1 })
                expect(data()).toMatchObject({ f: latest, remote: 1 })
                expect(sub.getState().isSynced).toBe(true)
                await sub.sync()
                expect(h.commitCount()).toBe(2)
            }
        )
    }
)

describe.each(['document', 'collection'] as const)(
    '%s sync() of an edit back to the snapshot value',
    (kind) => {
        // Firestore delivers the local echo on a timer, so a write can also
        // resolve before its echo arrives.
        it.each([
            ['in flight', false],
            ['acknowledged', true],
        ])(
            'keeps the edit while the write is %s with no echo, then writes it',
            async (_, acked) => {
                const { sub, snapshot, update, data, expectWrite } = setup(kind)

                snapshot({ f: 'A', remote: 0 })
                update('B')
                const first = sub.sync()
                await h.flushMicrotasks()
                expectWrite('B')
                if (acked) {
                    h.resolveNextCommit()
                    await first
                }

                // A equals the last snapshot, but the server is moving to B.
                // This sync() runs before the echo of B and must not drop A.
                update('A')
                await sub.sync()
                expect(h.commitCount()).toBe(1)
                expect(data().f).toBe('A')
                expect(sub.getState().isSynced).toBe(false)

                snapshot({ f: 'B', remote: 1 }, !acked)
                expect(data()).toMatchObject({ f: 'A', remote: 1 })
                expect(sub.getState().isSynced).toBe(false)

                if (!acked) {
                    h.resolveNextCommit()
                    await first
                }
                const second = sub.sync()
                await h.flushMicrotasks()
                expectWrite('A')
                h.resolveNextCommit()
                await second
                snapshot({ f: 'A', remote: 1 })
                expect(data()).toMatchObject({ f: 'A', remote: 1 })
                expect(sub.getState().isSynced).toBe(true)
                await sub.sync()
                expect(h.commitCount()).toBe(2)
            }
        )

        it('writes the edit with autosave when the echo is slower than the delay', async () => {
            useAutosave()
            const { sub, snapshot, update, data, expectWrite } = setup(kind)

            snapshot({ f: 'A', remote: 0 })
            update('B')
            await vi.advanceTimersByTimeAsync(1000)
            expectWrite('B')

            update('A')
            await vi.advanceTimersByTimeAsync(1000)
            expect(h.commitCount()).toBe(1)

            snapshot({ f: 'B', remote: 1 }, true)
            h.resolveNextCommit()
            await vi.advanceTimersByTimeAsync(1000)
            expect(data().f).toBe('A')
            expectWrite('A')

            h.resolveNextCommit()
            await vi.advanceTimersByTimeAsync(0)
            snapshot({ f: 'A', remote: 1 })
            await vi.advanceTimersByTimeAsync(1000)
            expect(data()).toMatchObject({ f: 'A', remote: 1 })
            expect(sub.getState().isSynced).toBe(true)
            expect(h.commitCount()).toBe(2)
        })

        it('exits without a write after an undo with no write in flight', async () => {
            const { sub, snapshot, update, data } = setup(kind)

            snapshot({ f: 'A', remote: 0 })
            update('B')
            await store.undoManager.undo()
            expect(data().f).toBe('A')
            expect(sub.getState().isSynced).toBe(false)

            await sub.sync()
            expect(h.commitCount()).toBe(0)
            expect(data().f).toBe('A')
            expect(sub.getState().isSynced).toBe(true)
        })
    }
)

describe('document undo of a delete that is in flight', () => {
    it('restores the document with autosave after the delete echo', async () => {
        useAutosave()
        const { sub, snapshot, data } = setup('document')

        snapshot({ f: 'A', remote: 0 })
        ;(sub.getHandle() as DocumentHandle<Data>).delete()
        await vi.advanceTimersByTimeAsync(1000)
        expect(h.pendingCommits()[0]?.kind).toBe('delete')

        await store.undoManager.undo()
        await vi.advanceTimersByTimeAsync(1000)
        expect(h.commitCount()).toBe(1)
        expect(sub.getState().isSynced).toBe(false)

        h.fireDocSnapshot(null, { hasPendingWrites: true })
        h.resolveNextCommit()
        expect(data()).toEqual({ f: 'A', remote: 0 })
        await vi.advanceTimersByTimeAsync(1000)
        const [commit] = h.pendingCommits()
        assert(commit)
        expect(commit.kind).toBe('set')
        expect(commit.data).toEqual({ f: 'A', remote: 0 })

        h.resolveNextCommit()
        await vi.advanceTimersByTimeAsync(0)
        snapshot({ f: 'A', remote: 0 })
        await vi.advanceTimersByTimeAsync(1000)
        expect(data()).toEqual({ f: 'A', remote: 0 })
        expect(sub.getState().isSynced).toBe(true)
        expect(h.commitCount()).toBe(2)
    })
})
