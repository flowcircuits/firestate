import { vi, describe, it, expect, beforeEach, afterEach, assert } from 'vitest'

vi.mock('firebase/firestore', async () => {
    const actual =
        await vi.importActual<typeof import('firebase/firestore')>(
            'firebase/firestore'
        )
    const { buildFirestoreMock } = await import('./test-harness')
    return buildFirestoreMock(actual as unknown as Record<string, unknown>)
})

import { deleteField, FieldPath, increment } from 'firebase/firestore'
import { createHarness, type Harness } from './test-harness'
import { createCollectionSubscription } from '../core/collection'
import { createDocumentSubscription } from '../core/document'
import { createStore, type FirestateStore } from '../core/store'
import { defineCollection, defineDocument } from '../registry/schema'

// Firestore's order for a rejected write: the listener shows the write (echo),
// the write promise rejects, then the listener shows the rollback.

interface Data {
    f: string
    g: number
    map?: Record<string, number>
}

const AUTOSAVE = 50
const docDef = defineDocument<Data>({ collection: 'docs', id: 'X' })
const colDef = defineCollection<Data>({ path: 'docs' })

let h: Harness
let store: FirestateStore
let onError: ReturnType<typeof vi.fn>
let stop: () => void

const flush = async () => {
    for (let i = 0; i < 5; i++) await h.flushMicrotasks()
}

/** One document `X`, read through a document or a collection subscription. */
const openDocument = () => {
    const sub = createDocumentSubscription({ store, definition: docDef })
    stop = sub.stop
    sub.load()
    return {
        sub,
        snapshot: (data: Data | null) => h.fireDocSnapshot(data),
        update: (diff: object) => sub.getHandle().update(diff),
        create: (data: Data) => sub.getHandle().set(data),
        remove: () => sub.getHandle().delete(),
        data: () => sub.getState().data,
        write: () => {
            const commit = h.pendingCommits().at(-1)
            assert(commit)
            return {
                type: commit.kind,
                fieldArgs: commit.fieldArgs,
                data: commit.data,
            }
        },
    }
}
const openCollection = () => {
    const sub = createCollectionSubscription({ store, definition: colDef })
    stop = sub.stop
    sub.load()
    return {
        sub,
        snapshot: (data: Data | null) =>
            h.fireCollectionSnapshot(data ? { X: data } : {}),
        update: (diff: object) => sub.getHandle().update({ X: diff }),
        create: (data: Data) => void sub.getHandle().add('X', data),
        remove: () => sub.getHandle().remove('X'),
        data: () => {
            const value = sub.getState().data.X
            if (value === undefined) return undefined
            const { id: _, ...rest } = value as Data & { id: string }
            return rest
        },
        write: () => {
            const ops = h.pendingCommits().at(-1)?.ops
            assert(ops?.length === 1)
            const { type, fieldArgs, data } = ops[0]!
            return { type, fieldArgs, data }
        },
    }
}

beforeEach(() => {
    vi.useFakeTimers()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    onError = vi.fn()
    store = createStore({ firestore: {} as never, autosave: AUTOSAVE, onError })
    h = createHarness()
})

afterEach(() => {
    stop()
    vi.useRealTimers()
    vi.restoreAllMocks()
})

describe.each([
    ['document', openDocument],
    ['collection', openCollection],
] as const)('%s write rejected after its echo', (_, open) => {
    type Subject = ReturnType<typeof open>

    const sync = async (t: Subject) => {
        void t.sub.sync()
        await flush()
    }
    const reject = async () => {
        h.rejectNextCommit('permission-denied')
        await flush()
    }
    const resolve = async () => {
        h.resolveNextCommit()
        await flush()
    }
    const expectFailed = (t: Subject) => {
        expect(t.sub.getState().isSynced).toBe(false)
        expect(t.sub.getState().error).toMatchObject({
            code: 'permission-denied',
        })
        expect(store.isSynced).toBe(false)
    }
    const expectClean = (t: Subject) => {
        expect(t.sub.getState()).toMatchObject({
            isSynced: true,
            error: undefined,
        })
        expect(store.isSynced).toBe(true)
    }
    const expectNoAutosave = async () => {
        const before = h.commitCount()
        await vi.advanceTimersByTimeAsync(AUTOSAVE * 4)
        expect(h.commitCount()).toBe(before)
    }

    it('keeps the edit and the error, and a later sync() saves it', async () => {
        const t = open()
        t.snapshot({ f: 'A', g: 0 })
        t.update({ f: 'B' })
        await sync(t)
        t.snapshot({ f: 'B', g: 0 })
        expectClean(t)

        await reject()
        expect(t.data()).toEqual({ f: 'B', g: 0 })
        expectFailed(t)
        expect(onError).toHaveBeenCalledTimes(1)

        t.snapshot({ f: 'A', g: 0 })
        expect(t.data()).toEqual({ f: 'B', g: 0 })
        expectFailed(t)
        await expectNoAutosave()

        // A collaborator's change merges in but does not hide the failure.
        t.snapshot({ f: 'A', g: 7 })
        expect(t.data()).toEqual({ f: 'B', g: 7 })
        expectFailed(t)
        await expectNoAutosave()

        await sync(t)
        expect(t.write()).toMatchObject({
            type: 'update',
            fieldArgs: [new FieldPath('f'), 'B'],
        })
        t.snapshot({ f: 'B', g: 7 })
        await resolve()
        expect(t.data()).toEqual({ f: 'B', g: 7 })
        expectClean(t)
        await sync(t)
        expect(h.commitCount()).toBe(2)
    })

    it('stays retryable when the retry is rejected too', async () => {
        const t = open()
        t.snapshot({ f: 'A', g: 0 })
        t.update({ f: 'B' })
        for (let attempt = 1; attempt <= 3; attempt++) {
            await sync(t)
            expect(h.commitCount()).toBe(attempt)
            t.snapshot({ f: 'B', g: 0 })
            await reject()
            t.snapshot({ f: 'A', g: 0 })
            expect(t.data()).toEqual({ f: 'B', g: 0 })
            expectFailed(t)
            await expectNoAutosave()
        }
    })

    it('can retry before the rollback snapshot arrives', async () => {
        const t = open()
        t.snapshot({ f: 'A', g: 0 })
        t.update({ f: 'B' })
        await sync(t)
        t.snapshot({ f: 'B', g: 0 })
        await reject()

        await sync(t)
        expect(t.write().fieldArgs).toEqual([new FieldPath('f'), 'B'])
        t.snapshot({ f: 'A', g: 0 })
        expect(t.data()).toEqual({ f: 'B', g: 0 })
        t.snapshot({ f: 'B', g: 0 })
        await resolve()
        expectClean(t)
    })

    it('settles a retry when the server already held the value', async () => {
        const t = open()
        t.snapshot({ f: 'A', g: 0 })
        t.update({ f: 'B' })
        await sync(t)
        t.snapshot({ f: 'B', g: 0 })
        // A collaborator also wrote B, so neither the rollback nor the retry
        // changes what the listener shows: no snapshot follows.
        await reject()
        expectFailed(t)

        await sync(t)
        // Firestore raises nothing for the retry.
        h.runFences()
        await resolve()
        expect(t.data()).toEqual({ f: 'B', g: 0 })
        expectClean(t)
    })

    it('keeps the failed edit next to a newer unsent edit', async () => {
        const t = open()
        t.snapshot({ f: 'A', g: 0 })
        t.update({ f: 'B' })
        await sync(t)
        t.snapshot({ f: 'B', g: 0 })
        t.update({ g: 1 })
        await reject()
        t.snapshot({ f: 'A', g: 0 })
        expect(t.data()).toEqual({ f: 'B', g: 1 })
        expectFailed(t)

        // The newer edit still autosaves, and takes the failed one along.
        await vi.advanceTimersByTimeAsync(AUTOSAVE)
        expect(h.commitCount()).toBe(2)
        expect(t.write().fieldArgs).toEqual([
            new FieldPath('f'),
            'B',
            new FieldPath('g'),
            1,
        ])
        t.snapshot({ f: 'B', g: 1 })
        await resolve()
        expectClean(t)
    })

    it('clears the error of a saved retry while a newer edit is pending', async () => {
        const t = open()
        t.snapshot({ f: 'A', g: 0 })
        t.update({ f: 'B' })
        await sync(t)
        t.snapshot({ f: 'B', g: 0 })
        await reject()
        t.snapshot({ f: 'A', g: 0 })
        await sync(t)
        t.update({ g: 1 })
        t.snapshot({ f: 'B', g: 0 })
        await resolve()
        expect(t.sub.getState()).toMatchObject({
            isSynced: false,
            error: undefined,
        })
        expect(t.data()).toEqual({ f: 'B', g: 1 })
    })

    it('does not revive an edit that a later write replaced', async () => {
        const t = open()
        t.snapshot({ f: 'A', g: 0 })
        t.update({ f: 'B' })
        await sync(t)
        t.snapshot({ f: 'B', g: 0 })
        t.update({ f: 'C' })
        await sync(t)
        t.snapshot({ f: 'C', g: 0 })

        await reject()
        expect(t.data()).toEqual({ f: 'C', g: 0 })
        expect(t.sub.getState().isSynced).toBe(true)
        await resolve()
        await sync(t)
        expect(h.commitCount()).toBe(2)
    })

    it('resends only the rejected part of overlapping writes', async () => {
        const t = open()
        t.snapshot({ f: 'A', g: 0 })
        t.update({ map: { a: 1, b: 1 } })
        await sync(t)
        t.snapshot({ f: 'A', g: 0, map: { a: 1, b: 1 } })
        t.update({ map: { a: 2 } })
        await sync(t)
        t.snapshot({ f: 'A', g: 0, map: { a: 2, b: 1 } })

        await reject()
        t.snapshot({ f: 'A', g: 0, map: { a: 2 } })
        await resolve()
        expect(t.data()).toEqual({ f: 'A', g: 0, map: { a: 2, b: 1 } })
        expectFailed(t)
        await sync(t)
        expect(t.write().fieldArgs).toEqual([new FieldPath('map', 'b'), 1])
    })

    it('keeps the latest value when every overlapping write is rejected', async () => {
        const t = open()
        t.snapshot({ f: 'A', g: 0 })
        for (const f of ['B', 'C']) {
            t.update({ f })
            await sync(t)
            t.snapshot({ f, g: 0 })
        }
        await reject()
        await reject()
        t.snapshot({ f: 'A', g: 0 })
        expect(t.data()).toEqual({ f: 'C', g: 0 })
        expectFailed(t)
    })

    it('retries an increment once', async () => {
        const t = open()
        t.snapshot({ f: 'A', g: 5 })
        t.update({ g: increment(1) })
        await sync(t)
        t.snapshot({ f: 'A', g: 6 })
        await reject()
        t.snapshot({ f: 'A', g: 5 })
        expectFailed(t)
        // The echo armed an autosave for the unresolved sentinel.
        await expectNoAutosave()

        await sync(t)
        expect(t.write().fieldArgs).toEqual([new FieldPath('g'), increment(1)])
        t.snapshot({ f: 'A', g: 6 })
        await resolve()
        t.snapshot({ f: 'A', g: 6 })
        expect(t.data()).toEqual({ f: 'A', g: 6 })
        expectClean(t)
        await expectNoAutosave()
    })

    it('clears the error without a write when the user takes the edit back', async () => {
        const t = open()
        t.snapshot({ f: 'A', g: 0 })
        t.update({ f: 'B' })
        await sync(t)
        t.snapshot({ f: 'B', g: 0 })
        await reject()
        t.snapshot({ f: 'A', g: 0 })
        t.update({ f: 'A' })
        await sync(t)
        expectClean(t)
        expect(h.commitCount()).toBe(1)
    })

    it('keeps a rejected creation', async () => {
        const t = open()
        t.snapshot(null)
        t.create({ f: 'N', g: 1 })
        await sync(t)
        t.snapshot({ f: 'N', g: 1 })
        await reject()
        t.snapshot(null)
        expect(t.data()).toEqual({ f: 'N', g: 1 })
        expectFailed(t)
        await expectNoAutosave()

        await sync(t)
        expect(t.write()).toMatchObject({ type: 'set', data: { f: 'N', g: 1 } })
        t.snapshot({ f: 'N', g: 1 })
        await resolve()
        expectClean(t)
    })

    it('retries a rejected creation that lost a field', async () => {
        const t = open()
        t.snapshot(null)
        t.create({ f: 'N', g: 1, map: { a: 1 } })
        await sync(t)
        t.snapshot({ f: 'N', g: 1, map: { a: 1 } })
        await reject()
        // The server already held the same document: no rollback snapshot.
        t.update({ map: deleteField() })
        await sync(t)
        const { type, data } = t.write()
        expect(type).toBe('set')
        expect(data).toMatchObject({ f: 'N', g: 1 })
        expect(data).not.toHaveProperty('map')
    })

    it('keeps a rejected delete', async () => {
        const t = open()
        t.snapshot({ f: 'A', g: 0 })
        t.remove()
        await sync(t)
        t.snapshot(null)
        expectClean(t)
        await reject()
        t.snapshot({ f: 'A', g: 0 })
        expect(t.data()).toBeUndefined()
        expectFailed(t)
        await expectNoAutosave()

        await sync(t)
        expect(t.write().type).toBe('delete')
        t.snapshot(null)
        await resolve()
        expect(t.data()).toBeUndefined()
        expectClean(t)
    })

    it('settles a retried delete of a document that is already gone', async () => {
        const t = open()
        t.snapshot({ f: 'A', g: 0 })
        t.remove()
        await sync(t)
        t.snapshot(null)
        // A collaborator deleted it too, so no snapshot brings it back.
        await reject()
        expectFailed(t)
        await sync(t)
        // Firestore raises nothing for the retry.
        h.runFences()
        await resolve()
        expect(t.data()).toBeUndefined()
        expectClean(t)
    })

    it('stays failed until the server accepts the retry', async () => {
        const t = open()
        t.snapshot({ f: 'A', g: 0 })
        t.update({ f: 'B' })
        await sync(t)
        t.snapshot({ f: 'B', g: 0 })
        await reject()
        t.snapshot({ f: 'A', g: 0 })
        await sync(t)
        t.snapshot({ f: 'B', g: 0 })
        expectFailed(t)
        await resolve()
        expectClean(t)
    })

    it('settles when two overlapping retries end differently', async () => {
        const t = open()
        t.snapshot({ f: 'A', g: 0 })
        t.update({ f: 'B' })
        await sync(t)
        t.snapshot({ f: 'B', g: 0 })
        await reject()
        t.snapshot({ f: 'A', g: 0 })
        await sync(t)
        await sync(t)
        await reject()
        t.snapshot({ f: 'B', g: 0 })
        expectFailed(t)
        await resolve()
        expect(t.data()).toEqual({ f: 'B', g: 0 })
        expectClean(t)
    })

    it('keeps the rejected removal of an empty map', async () => {
        const t = open()
        t.snapshot({ f: 'A', g: 0, map: {} })
        t.update({ map: deleteField() })
        await sync(t)
        t.snapshot({ f: 'A', g: 0 })
        await reject()
        t.snapshot({ f: 'A', g: 0, map: {} })
        expect(t.data()).toEqual({ f: 'A', g: 0 })
        expectFailed(t)
        await sync(t)
        expect(t.write().fieldArgs).toEqual([
            new FieldPath('map'),
            deleteField(),
        ])
    })

    describe('when the server already held the rejected value', () => {
        // No rollback snapshot follows, so the server still holds B.
        const rejectB = async () => {
            const t = open()
            t.snapshot({ f: 'A', g: 0 })
            t.update({ f: 'B' })
            await sync(t)
            t.snapshot({ f: 'B', g: 0 })
            await reject()
            t.update({ f: 'A' })
            return t
        }

        it('writes a newer edit back to the old value', async () => {
            const t = await rejectB()
            await sync(t)
            expect(t.write().fieldArgs).toEqual([new FieldPath('f'), 'A'])
            t.snapshot({ f: 'A', g: 0 })
            await resolve()
            expectClean(t)
        })

        it('keeps that edit through a snapshot of another field', async () => {
            const t = await rejectB()
            t.snapshot({ f: 'B', g: 7 })
            expect(t.data()).toEqual({ f: 'A', g: 7 })
            await sync(t)
            expect(t.write().fieldArgs).toEqual([new FieldPath('f'), 'A'])
        })
    })

    it('does not leave the store unsynced when stopped before the rejection', async () => {
        const t = open()
        t.snapshot({ f: 'A', g: 0 })
        t.update({ f: 'B' })
        await sync(t)
        t.snapshot({ f: 'B', g: 0 })
        t.sub.stop()
        await reject()
        expect(onError).toHaveBeenCalledTimes(1)
        expect(store.isSynced).toBe(true)
    })

    it.each(['before', 'after'])(
        'does not revive a document deleted remotely %s the rejection',
        async (order) => {
            const t = open()
            t.snapshot({ f: 'A', g: 0 })
            t.update({ f: 'B' })
            await sync(t)
            t.snapshot({ f: 'B', g: 0 })
            if (order === 'before') t.snapshot(null)
            await reject()
            if (order === 'after') t.snapshot(null)
            expect(t.data()).toBeUndefined()
            expect(t.sub.getState().isSynced).toBe(true)
            await sync(t)
            expect(h.commitCount()).toBe(1)
        }
    )
})

it('restores only the documents of the rejected batch', async () => {
    const sub = createCollectionSubscription({ store, definition: colDef })
    stop = sub.stop
    sub.load()
    const X = { f: 'A', g: 0 }
    h.fireCollectionSnapshot({ X, Y: X, Z: X })
    sub.getHandle().update({ X: { f: 'B' } })
    sub.getHandle().remove('Y')
    sub.getHandle().add('N', X)
    void sub.sync()
    await flush()
    h.fireCollectionSnapshot({ X: { f: 'B', g: 0 }, Z: X, N: X })
    h.rejectNextCommit('permission-denied')
    await flush()
    // The rollback also carries a collaborator's edit to Z.
    h.fireCollectionSnapshot({ X, Y: X, Z: { f: 'Z', g: 0 } })

    expect(sub.getState().data).toEqual({
        X: { id: 'X', f: 'B', g: 0 },
        Z: { id: 'Z', f: 'Z', g: 0 },
        N: { id: 'N', f: 'A', g: 0 },
    })
    void sub.sync()
    await flush()
    const ops = h.pendingCommits()[0]?.ops
    expect(ops?.map((op) => [op.type, (op.ref as { id: string }).id])).toEqual(
        expect.arrayContaining([
            ['update', 'X'],
            ['delete', 'Y'],
            ['set', 'N'],
        ])
    )
    expect(ops).toHaveLength(3)
})

describe('undo of a rejected collection delete', () => {
    const removeRejected = async () => {
        let undo: () => void = () => {}
        const sub = createCollectionSubscription({
            store,
            definition: colDef,
            onPushUndo: (action) => (undo = action),
        })
        stop = sub.stop
        sub.load()
        h.fireCollectionSnapshot({ X: { f: 'A', g: 0 } })
        sub.getHandle().remove('X')
        void sub.sync()
        await flush()
        h.fireCollectionSnapshot({})
        h.rejectNextCommit('permission-denied')
        await flush()
        return { sub, undo }
    }

    it('brings the document back without a write', async () => {
        const { sub, undo } = await removeRejected()
        h.fireCollectionSnapshot({ X: { f: 'A', g: 0 } })
        undo()
        await sub.sync()
        expect(h.commitCount()).toBe(1)
        expect(sub.getState()).toMatchObject({
            data: { X: { f: 'A', g: 0 } },
            isSynced: true,
            error: undefined,
        })
    })

    // The document is deleted, or a collaborator moved it out of the query.
    // A write from the old copy could recreate or overwrite it.
    it('writes nothing while the listener does not show the document', async () => {
        const { sub, undo } = await removeRejected()
        undo()
        // Firestore has delivered everything, and there was no rollback.
        h.runFences()
        await sub.sync()
        expect(h.commitCount()).toBe(1)
        expect(sub.getState()).toMatchObject({
            data: {},
            isSynced: true,
            error: undefined,
        })
    })
    it('creates the document when the app adds it again', async () => {
        const { sub } = await removeRejected()
        sub.getHandle().add('X', { f: 'A', g: 0 })
        void sub.sync()
        await flush()
        expect(h.pendingCommits()[0]?.ops).toMatchObject([
            { type: 'set', data: { id: 'X', f: 'A', g: 0 } },
        ])
        h.fireCollectionSnapshot({ X: { f: 'A', g: 0 } })
        h.resolveNextCommit()
        await flush()
        expect(sub.getState()).toMatchObject({
            data: { X: { f: 'A', g: 0 } },
            isSynced: true,
            error: undefined,
        })
    })
})
