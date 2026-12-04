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

import {
    FieldPath,
    Timestamp,
    arrayUnion,
    increment,
    limit,
    orderBy,
    type QueryConstraint,
    type WithFieldValue,
} from 'firebase/firestore'
import type {
    CollectionHandle,
    DeepPartial,
    DocumentHandle,
    UpdateOptions,
} from '../types'
import { createHarness, type Harness } from './test-harness'
import { createCollectionSubscription } from '../core/collection'
import { createDocumentSubscription } from '../core/document'
import { defineCollection, defineDocument } from '../registry/schema'
import { createStore, type FirestateStore } from '../core/store'

interface Data {
    f: string
    remote: number
    tags?: string[]
    at?: Timestamp | Date
    list?: Timestamp[]
    samples?: number[]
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
    const edit = (diff: WithFieldValue<DeepPartial<Data>>) => {
        if (kind === 'document') {
            const handle = sub.getHandle() as DocumentHandle<Data>
            handle.update(diff)
        } else {
            const handle = sub.getHandle() as CollectionHandle<Data>
            handle.update({ X: diff })
        }
    }
    const update = (f: string) => edit({ f })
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
    return { sub, snapshot, edit, update, data, expectWrite }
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
                const echoB = () => snapshot({ f: 'B', remote: 1 }, true)
                // Like Firestore, queue the echo on a timer before the write
                // resolves.
                const echoed =
                    acked &&
                    new Promise<void>((resolve) =>
                        setTimeout(() => {
                            echoB()
                            resolve()
                        }, 0)
                    )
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

                if (echoed) {
                    await echoed
                } else {
                    echoB()
                }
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

        it('settles the kept edit when the write fails before its echo', async () => {
            const { sub, snapshot, update, data } = setup(kind)

            snapshot({ f: 'A', remote: 0 })
            update('B')
            const first = sub.sync()
            await h.flushMicrotasks()
            update('A')
            await sub.sync()
            expect(sub.getState().isSynced).toBe(false)

            h.rejectNextCommit('unavailable')
            await first
            expect(data().f).toBe('A')
            expect(sub.getState().isSynced).toBe(true)
            expect(sub.getState().error).toBeDefined()
            expect(h.commitCount()).toBe(1)
        })

        it('keeps the edit held for a newer write when an older write fails', async () => {
            const { sub, snapshot, update, data, expectWrite } = setup(kind)

            snapshot({ f: 'A', remote: 0 })
            update('B')
            const first = sub.sync()
            await h.flushMicrotasks()
            snapshot({ f: 'B', remote: 0 }, true)
            update('C')
            const second = sub.sync()
            await h.flushMicrotasks()
            // B again matches the last snapshot while the write of C is in
            // flight.
            update('B')
            await sub.sync()

            h.rejectNextCommit('unavailable')
            await first
            expect(data().f).toBe('B')
            expect(sub.getState().isSynced).toBe(false)

            snapshot({ f: 'C', remote: 0 }, true)
            h.resolveNextCommit()
            await second
            const third = sub.sync()
            await h.flushMicrotasks()
            expectWrite('B')
            h.resolveNextCommit()
            await third
        })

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

        // A document releases its in-flight marker when sync() drops the
        // edit, so a later edit there is measured against the snapshot only.
        // A collection keeps the marker, so it is checked without one.
        it.each(
            ['acknowledged', 'still in flight', 'rejected later'].flatMap(
                (outcome) =>
                    kind === 'document'
                        ? [
                              [outcome, false],
                              [outcome, true],
                          ]
                        : [[outcome, false]]
            )
        )(
            'drops an edit back to the snapshot after a no-op transform (%s, later edit: %s)',
            async (outcome, laterEdit) => {
                const { sub, snapshot, edit, update, data, expectWrite } =
                    setup(kind)

                snapshot({ f: 'A', remote: 0, tags: ['A'] })
                // arrayUnion of a present element changes no data, so
                // Firestore raises no listener event for this write.
                edit({ tags: arrayUnion('A') })
                const first = sub.sync()
                await h.flushMicrotasks()
                if (outcome === 'acknowledged') {
                    h.resolveNextCommit()
                    await first
                }

                edit({ tags: ['A'] })
                await sub.sync()
                expect(sub.getState().isSynced).toBe(true)
                if (outcome === 'rejected later') {
                    h.rejectNextCommit('permission-denied')
                    await first
                    expect(sub.getState().isSynced).toBe(true)
                }

                // A later remote value stays, and no stale write goes out:
                // a later edit sends only its own field.
                if (laterEdit) update('C')
                snapshot({ f: 'A', remote: 0, tags: ['REMOTE'] })
                if (outcome === 'still in flight') {
                    h.resolveNextCommit()
                    await first
                }
                const next = sub.sync()
                await h.flushMicrotasks()
                if (laterEdit) {
                    expectWrite('C')
                    h.resolveNextCommit()
                }
                await next
                expect(data().tags).toEqual(['REMOTE'])
                expect(sub.getState().isSynced).toBe(!laterEdit)
                expect(h.commitCount()).toBe(laterEdit ? 2 : 1)
            }
        )

        it.each([
            ['a timestamp', (ns: number) => ({ at: new Timestamp(0, ns) })],
            [
                'an array of timestamps',
                (ns: number) => ({ list: [new Timestamp(0, ns)] }),
            ],
        ])(
            'does not re-send an edit back over a later remote value when a write of %s got no echo',
            async (_, value) => {
                const { sub, snapshot, edit, data } = setup(kind)

                snapshot({ f: 'A', remote: 0, ...value(1000) })
                // Firestore stores timestamps to the microsecond, so this
                // write leaves the stored value as it is and gets no echo.
                edit(value(1001))
                const first = sub.sync()
                await h.flushMicrotasks()
                h.resolveNextCommit()
                await first

                edit(value(1000))
                await sub.sync()
                expect(h.commitCount()).toBe(1)

                snapshot({ f: 'A', remote: 0, ...value(5000) })
                await sub.sync()
                expect(data()).toMatchObject(value(5000))
                expect(sub.getState().isSynced).toBe(true)
                expect(h.commitCount()).toBe(1)
            }
        )

        it('drops an edit back to the snapshot after a write of the stored instant as a Date', async () => {
            const { sub, snapshot, edit, data } = setup(kind)
            const stored = Timestamp.fromMillis(0)

            snapshot({ f: 'A', remote: 0, at: stored })
            // Firestore stores the Date as this same Timestamp, so the write
            // gets no echo.
            edit({ at: stored.toDate() })
            const first = sub.sync()
            await h.flushMicrotasks()
            h.resolveNextCommit()
            await first

            edit({ at: stored })
            await sub.sync()
            expect(sub.getState().isSynced).toBe(true)

            snapshot({ f: 'A', remote: 0, at: Timestamp.fromMillis(5000) })
            await sub.sync()
            expect(data().at).toEqual(Timestamp.fromMillis(5000))
            expect(sub.getState().isSynced).toBe(true)
            expect(h.commitCount()).toBe(1)
        })

        it('drops an edit back to the snapshot after a write of the stored instant as a Timestamp subclass', async () => {
            class AppTimestamp extends Timestamp {}
            const { sub, snapshot, edit, data } = setup(kind)
            const stored = new Timestamp(10, 0)

            snapshot({ f: 'A', remote: 0, at: stored })
            // Firestore stores the instant, not the class, so the write gets
            // no echo.
            edit({ at: new AppTimestamp(10, 0) })
            const first = sub.sync()
            await h.flushMicrotasks()
            h.resolveNextCommit()
            await first

            edit({ at: stored })
            await sub.sync()
            expect(sub.getState().isSynced).toBe(true)

            snapshot({ f: 'A', remote: 0, at: new Timestamp(99, 0) })
            await sub.sync()
            expect(data().at).toEqual(new Timestamp(99, 0))
            expect(sub.getState().isSynced).toBe(true)
            expect(h.commitCount()).toBe(1)
        })

        it('drops an edit back to the snapshot after a no-op transform beside an unchanged NaN', async () => {
            const { sub, snapshot, edit, data } = setup(kind)

            // A diff reports the unchanged NaN as changed, but the write
            // leaves it as it is.
            snapshot({ f: 'A', remote: 0, tags: ['A'], samples: [NaN] })
            edit({ tags: arrayUnion('A') })
            const first = sub.sync()
            await h.flushMicrotasks()
            h.resolveNextCommit()
            await first

            edit({ tags: ['A'] })
            await sub.sync()
            expect(sub.getState().isSynced).toBe(true)

            snapshot({ f: 'A', remote: 0, tags: ['REMOTE'], samples: [NaN] })
            await sub.sync()
            expect(data().tags).toEqual(['REMOTE'])
            expect(sub.getState().isSynced).toBe(true)
        })

        it('keeps an undo of a transform whose echo arrives before the next sync', async () => {
            const { sub, snapshot, edit, data } = setup(kind)

            snapshot({ f: 'A', remote: 0 })
            edit({ remote: increment(1) })
            const first = sub.sync()
            await h.flushMicrotasks()
            await store.undoManager.undo()
            snapshot({ f: 'A', remote: 1 }, true)
            expect(data().remote).toBe(0)
            expect(sub.getState().isSynced).toBe(false)

            h.resolveNextCommit()
            await first
            const second = sub.sync()
            await h.flushMicrotasks()
            const [commit] = h.pendingCommits()
            assert(commit)
            const args =
                kind === 'document'
                    ? commit.fieldArgs
                    : commit.ops?.[0]?.fieldArgs
            expect(args).toEqual([new FieldPath('remote'), 0])
            h.resolveNextCommit()
            await second
        })

        it.each(['before', 'after'])(
            'settles an edit back to the snapshot when the listener fails %s sync() holds it',
            async (order) => {
                const { sub, snapshot, update, data } = setup(kind)

                snapshot({ f: 'A', remote: 0 })
                update('B')
                const first = sub.sync()
                await h.flushMicrotasks()
                update('A')
                // A failed listener delivers no snapshot, so no echo.
                if (order === 'before') {
                    h.fireListenerError(new Error('read denied'))
                }
                await sub.sync()
                if (order === 'after') {
                    expect(sub.getState().isSynced).toBe(false)
                    h.fireListenerError(new Error('read denied'))
                }
                expect(data().f).toBe('A')
                expect(sub.getState().isSynced).toBe(true)

                h.resolveNextCommit()
                await first
                expect(h.commitCount()).toBe(1)
            }
        )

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

describe('document undo of a delete while an older update fails', () => {
    it('recreates the document after the delete', async () => {
        const { sub, snapshot, update, data } = setup('document')

        snapshot({ f: 'A', remote: 0 })
        update('B')
        const first = sub.sync()
        await h.flushMicrotasks()
        snapshot({ f: 'B', remote: 0 }, true)
        ;(sub.getHandle() as DocumentHandle<Data>).delete()
        const second = sub.sync()
        await h.flushMicrotasks()
        await store.undoManager.undo()

        // The older update fails; the restore is for the delete still in
        // flight.
        h.rejectNextCommit('unavailable')
        await first
        expect(data()).toEqual({ f: 'B', remote: 0 })

        h.resolveNextCommit()
        await second
        h.fireDocConfirmed(null)
        const third = sub.sync()
        await h.flushMicrotasks()
        const [commit] = h.pendingCommits()
        assert(commit)
        expect(commit.kind).toBe('set')
        expect(commit.data).toEqual({ f: 'B', remote: 0 })
        h.resolveNextCommit()
        await third
    })
})

describe('document undo of a delete that fails before its echo', () => {
    it('settles the restore without a write', async () => {
        const { sub, snapshot, data } = setup('document')

        snapshot({ f: 'A', remote: 0 })
        ;(sub.getHandle() as DocumentHandle<Data>).delete()
        const first = sub.sync()
        await h.flushMicrotasks()
        await store.undoManager.undo()
        await sub.sync()
        expect(sub.getState().isSynced).toBe(false)

        h.rejectNextCommit('unavailable')
        await first
        expect(data()).toEqual({ f: 'A', remote: 0 })
        expect(sub.getState().isSynced).toBe(true)
        expect(h.commitCount()).toBe(1)
    })
})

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

describe.each([
    ['the whole collection', []],
    ['a limited query', [orderBy('remote'), limit(1)]],
] as [string, QueryConstraint[]][])(
    'collection undo of an add while the add is in flight, for %s',
    (_, queryConstraints) => {
        it('writes the removal only when the query is sure to echo the add', async () => {
            const sub = createCollectionSubscription({
                store,
                definition: itemsDef,
                queryConstraints,
                onPushUndo: push,
            })
            stop = sub.stop
            sub.load()
            const handle = () => sub.getHandle() as CollectionHandle<Data>
            const docs = () => sub.getState().data as Record<string, Data>
            const isWholeCollection = queryConstraints.length === 0

            h.fireCollectionSnapshot({ X: { f: 'A', remote: 0 } })
            // With limit(1), Y falls outside the query, so its creation gets
            // no echo.
            handle().add('Y', { f: 'A', remote: 1 })
            const first = sub.sync()
            await h.flushMicrotasks()
            h.resolveNextCommit()
            await first

            await store.undoManager.undo()
            await sub.sync()
            expect(h.commitCount()).toBe(1)
            expect(sub.getState().isSynced).toBe(!isWholeCollection)

            if (isWholeCollection) {
                // The echo of the add: the undo stays and deletes Y.
                h.fireCollectionSnapshot(
                    { X: { f: 'A', remote: 0 }, Y: { f: 'A', remote: 1 } },
                    { hasPendingWrites: true }
                )
                expect(docs().Y).toBeUndefined()
                const second = sub.sync()
                await h.flushMicrotasks()
                expect(h.pendingCommits()[0]?.ops).toMatchObject([
                    { type: 'delete' },
                ])
                h.resolveNextCommit()
                await second
            } else {
                // Another client deletes X, so the unchanged Y enters the
                // query. Y must stay, with no write.
                h.fireCollectionSnapshot({ Y: { f: 'A', remote: 1 } })
                await sub.sync()
                expect(docs().Y).toMatchObject({ f: 'A', remote: 1 })
                expect(sub.getState().isSynced).toBe(true)
                expect(h.commitCount()).toBe(1)
            }
        })
    }
)

describe('collection no-op batches when the older one fails', () => {
    it('sends a later edit without the undone transform', async () => {
        const sub = createCollectionSubscription({
            store,
            definition: itemsDef,
            onPushUndo: push,
        })
        stop = sub.stop
        sub.load()
        const handle = () => sub.getHandle() as CollectionHandle<Data>
        const docs = () => sub.getState().data as Record<string, Data>
        const stored = { f: 'A', remote: 0, tags: ['A'] }
        h.fireCollectionSnapshot({ X: stored, Y: stored, Z: stored })

        // arrayUnion of a present element changes no data, so neither batch
        // gets an echo.
        handle().update({ Y: { tags: arrayUnion('A') } })
        const first = sub.sync()
        await h.flushMicrotasks()
        handle().update({ Y: { tags: ['A'] }, X: { tags: arrayUnion('A') } })
        const second = sub.sync()
        await h.flushMicrotasks()
        expect(
            h.pendingCommits().map((commit) => commit.ops?.[0]?.ref)
        ).toMatchObject([{ id: 'Y' }, { id: 'X' }])
        handle().update({ X: { tags: ['A'] } })
        await sub.sync()
        expect(sub.getState().isSynced).toBe(true)

        h.rejectNextCommit('permission-denied')
        await first
        h.resolveNextCommit()
        await second

        // A later edit to Z, then a collaborator's change to X.
        handle().update({ Z: { f: 'B' } })
        h.fireCollectionSnapshot({
            X: { ...stored, tags: ['remote'] },
            Y: stored,
            Z: stored,
        })
        expect(docs().X?.tags).toEqual(['remote'])
        const third = sub.sync()
        await h.flushMicrotasks()
        const [commit] = h.pendingCommits()
        assert(commit)
        expect(commit.ops).toHaveLength(1)
        expect(commit.ops?.[0]?.ref).toMatchObject({ id: 'Z' })
        expect(commit.ops?.[0]?.fieldArgs).toEqual([new FieldPath('f'), 'B'])
        h.resolveNextCommit()
        await third
    })
})

describe('collection add of a path outside the collection', () => {
    it('drops an undo of it without waiting for an echo', async () => {
        const { sub, snapshot } = setup('collection')
        const handle = () => sub.getHandle() as CollectionHandle<Data>

        snapshot({ f: 'A', remote: 0 })
        // The id is a path, so the document lands in a subcollection that
        // this listener does not watch.
        handle().add('A/children/B', { f: 'A', remote: 1 })
        const first = sub.sync()
        await h.flushMicrotasks()
        h.resolveNextCommit()
        await first

        await store.undoManager.undo()
        await sub.sync()
        expect(sub.getState().isSynced).toBe(true)
        expect(h.commitCount()).toBe(1)
    })
})

describe('collection undo of a transform synced before its echo', () => {
    it('restores the value when the echo comes after a later edit', async () => {
        const { sub, snapshot, edit, update, data } = setup('collection')

        snapshot({ f: 'A', remote: 0 })
        edit({ remote: increment(1) })
        const first = sub.sync()
        await h.flushMicrotasks()
        await store.undoManager.undo()
        await sub.sync()
        update('C')

        // The echo of the increment: the undo still applies.
        snapshot({ f: 'A', remote: 1 }, true)
        expect(data()).toMatchObject({ f: 'C', remote: 0 })
        h.resolveNextCommit()
        await first

        const second = sub.sync()
        await h.flushMicrotasks()
        const [commit] = h.pendingCommits()
        assert(commit)
        expect(commit.ops?.[0]?.fieldArgs).toEqual([
            new FieldPath('f'),
            'C',
            new FieldPath('remote'),
            0,
        ])
        h.resolveNextCommit()
        await second
    })
})

describe('collection constraints added before the listener attaches', () => {
    it('judge an add by the query the listener runs', async () => {
        const queryConstraints: QueryConstraint[] = []
        const sub = createCollectionSubscription({
            store,
            definition: itemsDef,
            queryConstraints,
            onPushUndo: push,
        })
        stop = sub.stop
        queryConstraints.push(orderBy('remote'), limit(1))
        sub.load()
        const handle = () => sub.getHandle() as CollectionHandle<Data>

        h.fireCollectionSnapshot({ X: { f: 'A', remote: 0 } })
        // With limit(1), Y falls outside the query and gets no echo.
        handle().add('Y', { f: 'A', remote: 1 })
        const first = sub.sync()
        await h.flushMicrotasks()
        h.resolveNextCommit()
        await first

        await store.undoManager.undo()
        await sub.sync()
        expect(sub.getState().isSynced).toBe(true)
        expect(h.commitCount()).toBe(1)
    })
})

describe('document undo of a second delete while the first delete fails', () => {
    it('keeps the restore and writes it after the second delete', async () => {
        const { sub, snapshot, data } = setup('document')

        snapshot({ f: 'A', remote: 0 })
        ;(sub.getHandle() as DocumentHandle<Data>).delete()
        const first = sub.sync()
        await h.flushMicrotasks()
        const second = sub.sync()
        await h.flushMicrotasks()
        expect(h.pendingCommits().map((commit) => commit.kind)).toEqual([
            'delete',
            'delete',
        ])
        await store.undoManager.undo()

        // The first delete fails; the restore is for the second, still in
        // flight.
        h.rejectNextCommit('unavailable')
        await first
        h.resolveNextCommit()
        await second
        h.fireDocConfirmed(null)
        expect(data()).toEqual({ f: 'A', remote: 0 })

        const third = sub.sync()
        await h.flushMicrotasks()
        const [commit] = h.pendingCommits()
        assert(commit)
        expect(commit.kind).toBe('set')
        expect(commit.data).toEqual({ f: 'A', remote: 0 })
        h.resolveNextCommit()
        await third
    })
})

describe('document undo of a second delete while the first delete succeeds', () => {
    it('keeps the restore when the second delete fails', async () => {
        const { sub, snapshot, data } = setup('document')

        snapshot({ f: 'A', remote: 0 })
        ;(sub.getHandle() as DocumentHandle<Data>).delete()
        const first = sub.sync()
        await h.flushMicrotasks()
        const second = sub.sync()
        await h.flushMicrotasks()
        await store.undoManager.undo()

        // The first delete removes the document before any snapshot shows
        // it, so the last snapshot is stale and the restore is still needed.
        h.resolveNextCommit()
        await first
        h.rejectNextCommit('permission-denied')
        await second
        h.fireDocConfirmed(null)
        expect(data()).toEqual({ f: 'A', remote: 0 })

        const third = sub.sync()
        await h.flushMicrotasks()
        const [commit] = h.pendingCommits()
        assert(commit)
        expect(commit.kind).toBe('set')
        expect(commit.data).toEqual({ f: 'A', remote: 0 })
        h.resolveNextCommit()
        await third
    })
})

describe('document fresh undo after sync() held an earlier one', () => {
    it('keeps the fresh restore when the second delete fails', async () => {
        const { sub, snapshot, data } = setup('document')

        snapshot({ f: 'A', remote: 0 })
        ;(sub.getHandle() as DocumentHandle<Data>).delete()
        const first = sub.sync()
        await h.flushMicrotasks()
        const second = sub.sync()
        await h.flushMicrotasks()
        await store.undoManager.undo()
        // sync() holds this restore for the second delete's echo.
        await sub.sync()
        // A redo and a new undo replace it with a fresh restore that no
        // sync() has seen.
        await store.undoManager.redo()
        await store.undoManager.undo()
        expect(h.commitCount()).toBe(2)

        h.resolveNextCommit()
        await first
        h.rejectNextCommit('permission-denied')
        await second
        h.fireDocConfirmed(null)
        expect(data()).toEqual({ f: 'A', remote: 0 })

        const third = sub.sync()
        await h.flushMicrotasks()
        const [commit] = h.pendingCommits()
        assert(commit)
        expect(commit.kind).toBe('set')
        expect(commit.data).toEqual({ f: 'A', remote: 0 })
        h.resolveNextCommit()
        await third
    })
})

describe('document set rejected after a missing snapshot', () => {
    it('is not sent again by autosave', async () => {
        useAutosave()
        const { sub, snapshot } = setup('document')

        snapshot({ f: 'A', remote: 0 })
        ;(sub.getHandle() as DocumentHandle<Data>).set({ f: 'B', remote: 0 })
        await vi.advanceTimersByTimeAsync(1000)
        expect(h.pendingCommits()[0]?.kind).toBe('set')

        // The set is already sent, so this snapshot must not schedule it
        // again; after the rejection, only an edit or sync() retries it.
        h.fireDocConfirmed(null)
        h.rejectNextCommit('permission-denied')
        await vi.advanceTimersByTimeAsync(1000)
        expect(sub.getState().error).toBeDefined()
        expect(h.commitCount()).toBe(1)
    })
})

describe('document set held for an update echo, then deleted remotely', () => {
    it('writes the set with autosave after the missing snapshot', async () => {
        useAutosave()
        const { sub, snapshot, update } = setup('document')

        snapshot({ f: 'A', remote: 0 })
        update('B')
        await vi.advanceTimersByTimeAsync(1000)
        // A matches the last snapshot, so sync() holds it for B's echo.
        ;(sub.getHandle() as DocumentHandle<Data>).set({ f: 'A', remote: 0 })
        await vi.advanceTimersByTimeAsync(1000)
        expect(h.commitCount()).toBe(1)

        h.fireDocConfirmed(null)
        h.rejectNextCommit('not-found')
        await vi.advanceTimersByTimeAsync(1000)
        const [commit] = h.pendingCommits()
        assert(commit)
        expect(commit.kind).toBe('set')
        expect(commit.data).toEqual({ f: 'A', remote: 0 })
        expect(h.commitCount()).toBe(2)
    })
})

describe('document create that fails after its optimistic echo', () => {
    it('keeps the set for a retry', async () => {
        const { sub } = setup('document')

        h.fireDocConfirmed(null)
        ;(sub.getHandle() as DocumentHandle<Data>).set({ f: 'A', remote: 0 })
        const first = sub.sync()
        await h.flushMicrotasks()
        h.fireDocSnapshot({ f: 'A', remote: 0 }, { hasPendingWrites: true })
        h.rejectNextCommit('permission-denied')
        await first
        h.fireDocConfirmed(null)
        expect(sub.getState().isSynced).toBe(false)

        const second = sub.sync()
        await h.flushMicrotasks()
        const [commit] = h.pendingCommits()
        assert(commit)
        expect(commit.kind).toBe('set')
        expect(commit.data).toEqual({ f: 'A', remote: 0 })
        h.resolveNextCommit()
        await second
    })
})

describe.each(['document', 'collection'] as const)(
    '%s listener replaced by an automatic retry',
    (kind) => {
        it('keeps a held edit when sync() runs while the listener is replaced', async () => {
            const sub =
                kind === 'document'
                    ? createDocumentSubscription({
                          store,
                          definition: defineDocument<Data>({
                              collection: 'docs',
                              id: 'd1',
                              retryOnError: true,
                              retryInterval: 0,
                          }),
                      })
                    : createCollectionSubscription({
                          store,
                          definition: defineCollection<Data>({
                              path: 'items',
                              retryOnError: true,
                              retryInterval: 0,
                          }),
                      })
            stop = sub.stop
            sub.load()
            const snapshot = (f: string, pending = false) => {
                const data = { f, remote: 0 }
                if (kind === 'document') {
                    h.fireDocSnapshot(data, { hasPendingWrites: pending })
                } else {
                    h.fireCollectionSnapshot(
                        { X: data },
                        { hasPendingWrites: pending }
                    )
                }
            }
            const update = (f: string) => {
                if (kind === 'document') {
                    ;(sub.getHandle() as DocumentHandle<Data>).update({ f })
                } else {
                    ;(sub.getHandle() as CollectionHandle<Data>).update({
                        X: { f },
                    })
                }
            }
            const shown = () => {
                const data = sub.getState().data
                return kind === 'document'
                    ? (data as Data).f
                    : (data as Record<string, Data>).X!.f
            }
            vi.spyOn(console, 'warn').mockImplementation(() => {})

            snapshot('A')
            update('B')
            const first = sub.sync()
            await h.flushMicrotasks()
            update('A')
            await sub.sync()
            expect(sub.getState().isSynced).toBe(false)

            // Replacing the listener notifies store subscribers; one calls
            // sync() before the new listener attaches.
            const unsubscribe = store.subscribeToSyncState(() => {
                unsubscribe()
                void sub.sync()
            })
            h.fireListenerError(new Error('unavailable'))
            await new Promise((resolve) => setTimeout(resolve, 0))
            await h.flushMicrotasks()

            // The new listener's first snapshot is the echo of B.
            snapshot('B', true)
            expect(shown()).toBe('A')
            expect(sub.getState().isSynced).toBe(false)

            h.resolveNextCommit()
            await first
            const second = sub.sync()
            await h.flushMicrotasks()
            expect(h.commitCount()).toBe(2)
            h.resolveNextCommit()
            await second
        })
    }
)
