import { vi, describe, it, expect, beforeEach, afterEach, assert } from 'vitest'

vi.mock('firebase/firestore', async () => {
    const actual =
        await vi.importActual<typeof import('firebase/firestore')>(
            'firebase/firestore'
        )
    const { buildFirestoreMock } = await import('./test-harness')
    return buildFirestoreMock(actual as unknown as Record<string, unknown>)
})

import {
    arrayUnion,
    FieldPath,
    increment,
    serverTimestamp,
} from 'firebase/firestore'
import { createHarness, type Harness } from './test-harness'
import { createCollectionSubscription } from '../core/collection'
import { createDocumentSubscription } from '../core/document'
import { createStore, type FirestateStore } from '../core/store'
import { defineCollection, defineDocument } from '../registry/schema'
import type { UpdateOptions } from '../types'

// Two writes are in flight and the listener has shown neither. Firestore raises
// one snapshot for each change of its local view, in order, so the snapshot of
// the older write (its echo) arrives while a newer write is already made.

interface Data {
    f: string
    g: number
}

let h: Harness
let store: FirestateStore
let stop: () => void

const flush = async () => {
    for (let i = 0; i < 5; i++) await h.flushMicrotasks()
}

const onPushUndo = (
    undo: () => void,
    redo: () => void,
    options?: UpdateOptions
) => store.undoManager.push({ undo, redo, groupId: options?.undoGroupId })

/** One document `X`, read through a document or a collection subscription. */
const openDocument = () => {
    const definition = defineDocument<Data>({ collection: 'docs', id: 'X' })
    const sub = createDocumentSubscription({ store, definition, onPushUndo })
    stop = sub.stop
    sub.load()
    return {
        sub,
        snapshot: (data: Data | null) => h.fireDocSnapshot(data),
        update: (diff: object) => sub.getHandle().update(diff),
        remove: () => sub.getHandle().delete(),
        data: () => sub.getState().data,
        written: () => h.pendingCommits().at(-1)?.fieldArgs,
    }
}
const openCollection = () => {
    const definition = defineCollection<Data>({ path: 'docs' })
    const sub = createCollectionSubscription({ store, definition, onPushUndo })
    stop = sub.stop
    sub.load()
    return {
        sub,
        snapshot: (data: Data | null) =>
            h.fireCollectionSnapshot(data ? { X: data } : {}),
        update: (diff: object) => sub.getHandle().update({ X: diff }),
        remove: () => sub.getHandle().remove('X'),
        data: () => {
            const value = sub.getState().data.X
            if (value === undefined) return undefined
            const { id: _, ...rest } = value as Data & { id: string }
            return rest
        },
        written: () => h.pendingCommits().at(-1)?.ops?.[0]?.fieldArgs,
    }
}

const A: Data = { f: 'A', g: 0 }
const B: Data = { f: 'B', g: 0 }
const C: Data = { f: 'C', g: 0 }

beforeEach(() => {
    vi.clearAllMocks()
    // Rejected writes log their error; the assertions cover the outcome.
    vi.spyOn(console, 'error').mockImplementation(() => {})
    store = createStore({ firestore: {} as never, autosave: 0 })
    h = createHarness()
})

afterEach(() => {
    stop()
    vi.restoreAllMocks()
})

describe.each([
    ['document', openDocument],
    ['collection', openCollection],
])('%s: an older write echo arrives after a newer write', (_, open) => {
    const start = async (...edits: object[]) => {
        const t = open()
        t.snapshot(A)
        for (const edit of edits) {
            t.update(edit)
            void t.sub.sync()
            await flush()
        }
        return t
    }

    it('keeps an unsynced undo through both echoes and then writes it', async () => {
        const t = await start({ f: 'B' }, { f: 'C' })
        await store.undoManager.undo()

        t.snapshot(B)
        expect(t.data()).toEqual(B)
        expect(t.sub.getState().isSynced).toBe(false)

        t.snapshot(C)
        expect(t.data()).toEqual(B)
        expect(t.sub.getState().isSynced).toBe(false)

        h.resolveNextCommit()
        h.resolveNextCommit()
        await flush()
        void t.sub.sync()
        await flush()
        expect(t.written()).toEqual([new FieldPath('f'), 'B'])

        t.snapshot(B)
        h.resolveNextCommit()
        await flush()
        expect(t.data()).toEqual(B)
        expect(t.sub.getState().isSynced).toBe(true)
        expect(h.commitCount()).toBe(3)
    })

    it('writes the undo when sync() runs between the echoes', async () => {
        const t = await start({ f: 'B' }, { f: 'C' })
        await store.undoManager.undo()
        t.snapshot(B)

        void t.sub.sync()
        await flush()
        expect(t.written()).toEqual([new FieldPath('f'), 'B'])

        // Nothing new to send, and the older value must not show in between.
        await t.sub.sync()
        expect(h.commitCount()).toBe(3)

        t.snapshot(C)
        expect(t.data()).toEqual(B)
        t.snapshot(B)
        expect(t.data()).toEqual(B)
        expect(t.sub.getState().isSynced).toBe(true)
    })

    it('keeps the undo while more than one newer echo is to come', async () => {
        const t = await start({ f: 'B' }, { g: 1 }, { f: 'D' })
        await store.undoManager.undo()
        for (const shown of [B, { f: 'B', g: 1 }, { f: 'D', g: 1 }]) {
            t.snapshot(shown)
            expect(t.data()).toEqual({ f: 'B', g: 1 })
            expect(t.sub.getState().isSynced).toBe(false)
        }
    })

    it('tells apart writes that return to an earlier value', async () => {
        const t = await start({ f: 'B' }, { f: 'C' }, { f: 'B' })
        t.update({ f: 'C' })
        for (const shown of [B, C, B]) {
            t.snapshot(shown)
            expect(t.data()).toEqual(C)
            expect(t.sub.getState().isSynced).toBe(false)
        }
    })

    it('keeps an undo that a sync() of another field did not send', async () => {
        const t = await start({ f: 'B' })
        await store.undoManager.undo()
        t.update({ g: 1 })
        void t.sub.sync()
        await flush()
        for (const shown of [B, { f: 'B', g: 1 }]) {
            t.snapshot(shown)
            expect(t.data()).toEqual({ f: 'A', g: 1 })
            expect(t.sub.getState().isSynced).toBe(false)
        }
    })

    it('keeps the undo of an increment', async () => {
        const t = await start({ f: 'B' }, { g: increment(1) })
        await store.undoManager.undo()
        t.snapshot(B)
        t.snapshot({ f: 'B', g: 1 })
        expect(t.data()).toEqual(B)
        expect(t.sub.getState().isSynced).toBe(false)
    })

    it.each(['before', 'after'])(
        'sends an increment once when sync() runs between the echoes %s it is saved',
        async (timing) => {
            const t = await start({ f: 'B' }, { g: increment(1) })
            const resolve = async () => {
                h.resolveNextCommit()
                h.resolveNextCommit()
                await flush()
            }
            if (timing === 'after') await resolve()
            t.snapshot(B)
            await t.sub.sync()
            expect(h.commitCount()).toBe(2)

            // A newer edit is sent without the increment.
            t.update({ f: 'C' })
            void t.sub.sync()
            await flush()
            expect(t.written()).toEqual([new FieldPath('f'), 'C'])

            if (timing === 'before') await resolve()
            t.snapshot({ f: 'B', g: 1 })
            expect(t.data()).toEqual({ f: 'C', g: 1 })
            t.snapshot({ f: 'C', g: 1 })
            h.resolveNextCommit()
            await flush()
            expect(t.data()).toEqual({ f: 'C', g: 1 })
            expect(t.sub.getState().isSynced).toBe(true)
            await t.sub.sync()
            expect(h.commitCount()).toBe(3)
        }
    )

    it.each(['before', 'after'])(
        'sends a timestamp that an edit %s the older echo requests again',
        async (timing) => {
            const t = await start({ f: 'B' }, { g: serverTimestamp() })
            const requested = serverTimestamp()
            if (timing === 'after') t.snapshot(B)
            t.update({ f: 'C', g: requested })
            if (timing === 'before') t.snapshot(B)
            void t.sub.sync()
            await flush()
            expect(t.written()).toHaveLength(4)
            expect(t.written()).toContain(requested)
        }
    )

    it('sends an increment in a new map once', async () => {
        const t = await start({ f: 'B' }, { stats: { count: increment(1) } })
        t.snapshot(B)
        t.update({ g: 1 })
        void t.sub.sync()
        await flush()
        expect(t.written()).toEqual([new FieldPath('g'), 1])
    })

    it('recognizes a save after a transform that changed nothing', async () => {
        const stored = { ...A, tags: ['a'] }
        const t = open()
        t.snapshot(stored)
        for (const edit of [{ tags: arrayUnion('a') }, { f: 'B' }]) {
            t.update(edit)
            void t.sub.sync()
            await flush()
        }
        h.resolveNextCommit()
        await flush()
        // The union raises no snapshot of its own.
        t.snapshot({ ...stored, f: 'B' })
        h.resolveNextCommit()
        await flush()
        expect(t.data()).toEqual({ ...stored, f: 'B' })
        expect(t.sub.getState().isSynced).toBe(true)
    })

    it('waits for the echo of an increment when a newer write masks it', async () => {
        const t = await start({ g: 1 }, { g: increment(1) }, { g: 1 })
        t.update({ g: 2 })
        for (const g of [1, 2, 1]) {
            t.snapshot({ f: 'A', g })
            expect(t.data()).toEqual({ f: 'A', g: 2 })
            expect(t.sub.getState().isSynced).toBe(false)
        }
    })

    it('is synced after both echoes when nothing was undone', async () => {
        const t = await start({ f: 'B' }, { f: 'C' })
        t.snapshot(B)
        expect(t.data()).toEqual(C)
        t.snapshot(C)
        expect(t.data()).toEqual(C)
        expect(t.sub.getState().isSynced).toBe(true)
    })

    it('settles on the first echo when the second sync() changed nothing', async () => {
        const t = await start({ f: 'B' })
        void t.sub.sync()
        await flush()
        t.snapshot(B)
        expect(t.sub.getState().isSynced).toBe(true)
    })

    it('follows a collaborator on fields the user did not edit', async () => {
        const t = await start({ f: 'B' }, { f: 'C' })
        await store.undoManager.undo()
        t.snapshot({ f: 'B', g: 1 })
        expect(t.data()).toEqual({ f: 'B', g: 1 })
        t.snapshot({ f: 'C', g: 2 })
        expect(t.data()).toEqual({ f: 'B', g: 2 })
    })

    it('settles when the newer write changes nothing and gets no echo', async () => {
        const t = await start({ f: 'B' }, { g: increment(0) })
        await store.undoManager.undo()
        t.snapshot(B)
        void t.sub.sync()
        await flush()
        while (h.pendingCommits().length) h.resolveNextCommit()
        await flush()
        h.runFences()
        expect(t.data()).toEqual(B)
        expect(t.sub.getState().isSynced).toBe(true)

        t.snapshot({ f: 'B', g: 9 })
        expect(t.data()).toEqual({ f: 'B', g: 9 })
        expect(t.sub.getState().isSynced).toBe(true)
    })
})

// Firestore completes writes in order, and a write can complete before its echo
// is delivered. When both writes are rejected before the first echo, the undo
// itself returns to a rejected value, so that case is left out.
const outcomes = [
    ['resolve', 'resolve'],
    ['resolve', 'reject'],
    ['reject', 'resolve'],
    ['reject', 'reject'],
] as const
const timings = [
    'before the results',
    'between the results',
    'after the results',
]
const cases = (
    [
        ['document update, update', openDocument, 'update'],
        ['document update, delete', openDocument, 'remove'],
        ['collection update, update', openCollection, 'update'],
    ] as const
).flatMap(([name, open, second]) =>
    outcomes.flatMap((results) =>
        timings
            .filter(
                (timing) =>
                    results.join() !== 'reject,reject' ||
                    timing !== 'after the results'
            )
            .map(
                (timing) =>
                    [
                        name,
                        results.join('/'),
                        timing,
                        open,
                        second,
                        results,
                    ] as const
            )
    )
)

describe('an undo of the second of two writes in flight', () => {
    it.each(cases)(
        '%s, %s, first echo %s',
        async (_name, _results, timing, open, second, results) => {
            const t = open()
            t.snapshot(A)
            t.update({ f: 'B' })
            void t.sub.sync()
            await flush()
            if (second === 'update') t.update({ f: 'C' })
            else t.remove()
            void t.sub.sync()
            await flush()
            await store.undoManager.undo()

            // The snapshots Firestore raises: both echoes, then one for each
            // change of the view when a write is rejected.
            const secondValue = second === 'update' ? C : null
            let server: Data | null = A
            let shown = secondValue
            const queue: (Data | null)[] = [B, secondValue]
            const deliver = () => queue.splice(0).forEach(t.snapshot)

            if (timing === 'before the results') deliver()
            for (const [index, result] of results.entries()) {
                if (index === 1 && timing === 'between the results') deliver()
                if (result === 'resolve') {
                    server = index === 0 ? B : secondValue
                    h.resolveNextCommit()
                } else {
                    h.rejectNextCommit('permission-denied')
                }
                await flush()
                const next: Data | null = index === 0 ? secondValue : server
                if (next !== shown) queue.push(next)
                shown = next
                if (timing !== 'after the results' && index === 1) deliver()
            }
            deliver()

            expect(t.data()).toEqual(B)
            expect(t.sub.getState().isSynced).toBe(server === B)

            void t.sub.sync()
            await flush()
            const [commit] = h.pendingCommits()
            if (server === B) {
                expect(commit).toBeUndefined()
                return
            }
            assert(commit)
            // Undoing a delete restores the whole document. If the server
            // rejected the delete, only the lost edit is missing.
            if (server === null) {
                expect(commit).toMatchObject({ kind: 'set', data: B })
            } else {
                expect(t.written()).toContain('B')
            }
            h.resolveNextCommit()
            t.snapshot(B)
            await flush()
            // A restored document settles on the next sync.
            await t.sub.sync()
            expect(t.data()).toEqual(B)
            expect(t.sub.getState()).toMatchObject({
                isSynced: true,
                error: undefined,
            })
        }
    )
})

describe('collection batches on different documents', () => {
    const open = () => {
        const definition = defineCollection<Data>({ path: 'docs' })
        const sub = createCollectionSubscription({
            store,
            definition,
            onPushUndo,
        })
        stop = sub.stop
        sub.load()
        h.fireCollectionSnapshot({ X: A, Y: A })
        return sub
    }
    const sync = async (sub: ReturnType<typeof open>) => {
        void sub.sync()
        await flush()
    }

    it('keeps an undo on one document when another document echoes first', async () => {
        const sub = open()
        sub.getHandle().update({ X: { f: 'B' } })
        await sync(sub)
        sub.getHandle().update({ Y: { f: 'C' } })
        await sync(sub)
        await store.undoManager.undo()

        h.fireCollectionSnapshot({ X: B, Y: A })
        h.fireCollectionSnapshot({ X: B, Y: C })
        expect(sub.getState().data).toMatchObject({ X: B, Y: A })
        expect(sub.getState().isSynced).toBe(false)
    })

    it('deletes an added document when its add is undone between the echoes', async () => {
        const sub = open()
        sub.getHandle().update({ X: { f: 'B' } })
        await sync(sub)
        sub.getHandle().add('Z', C)
        await sync(sub)
        await store.undoManager.undo()
        h.fireCollectionSnapshot({ X: B, Y: A })

        await sync(sub)
        expect(h.pendingCommits().at(-1)?.ops).toMatchObject([
            { type: 'delete', ref: { id: 'Z' } },
        ])
    })

    it('creates a removed document again when sync() runs between the echoes', async () => {
        const sub = open()
        sub.getHandle().update({ X: { f: 'B' } })
        await sync(sub)
        sub.getHandle().remove('Y')
        await sync(sub)
        await store.undoManager.undo()
        h.fireCollectionSnapshot({ X: B, Y: A })

        // Who deleted Y is not known yet, so this waits for the next snapshot.
        await sync(sub)
        expect(h.commitCount()).toBe(2)
        h.fireCollectionSnapshot({ X: B })
        await flush()
        expect(h.pendingCommits().at(-1)?.ops).toMatchObject([
            { type: 'set', ref: { id: 'Y' }, data: A },
        ])
    })

    it('keeps a document that a newer write creates again', async () => {
        const sub = open()
        sub.getHandle().remove('Y')
        await sync(sub)
        h.fireCollectionSnapshot({ X: A })
        sub.getHandle().update({ X: { f: 'B' } })
        await sync(sub)
        sub.getHandle().add('Y', C)
        await sync(sub)
        // The rejected delete puts Y back into the confirmed state.
        h.rejectNextCommit('permission-denied')
        await flush()

        h.fireCollectionSnapshot({ X: B })
        expect(sub.getState().data.Y).toMatchObject(C)
        h.fireCollectionSnapshot({ X: B, Y: C })
        h.resolveNextCommit()
        h.resolveNextCommit()
        await flush()
        await sync(sub)
        expect(sub.getState().data.Y).toMatchObject(C)
        expect(h.pendingCommits()).toEqual([])
    })

    it('does not revive a document a collaborator deleted before the older echo', async () => {
        const sub = open()
        sub.getHandle().update({ X: { f: 'B' } })
        await sync(sub)
        sub.getHandle().update({ Y: { f: 'C' } })
        await sync(sub)
        await store.undoManager.undo()

        h.fireCollectionSnapshot({ X: B })
        expect(Object.keys(sub.getState().data)).toEqual(['X'])
        h.resolveNextCommit()
        h.rejectNextCommit('not-found')
        await flush()
        h.runFences()
        h.fireCollectionSnapshot({ X: B, Y: { f: 'new', g: 5 } })
        expect(sub.getState().data.Y).toMatchObject({ f: 'new', g: 5 })
        expect(sub.getState().isSynced).toBe(true)
    })
})
