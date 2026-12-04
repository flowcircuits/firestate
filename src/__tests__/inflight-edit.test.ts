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

import { initializeApp } from 'firebase/app'
import {
    FieldPath,
    Timestamp,
    arrayUnion,
    getFirestore,
    increment,
    limit,
    onSnapshot,
    onSnapshotsInSync,
    updateDoc,
    writeBatch,
    type WriteBatch,
    orderBy,
    type DocumentReference,
    type QueryConstraint,
    type WithFieldValue,
} from 'firebase/firestore'
import type {
    CollectionHandle,
    DeepPartial,
    DocumentHandle,
    UpdateOptions,
} from '../types'
import { createHarness, firestoreError, type Harness } from './test-harness'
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
    ref?: DocumentReference
}

// The harness mocks doc(); reference values need the real one.
const { doc: realDoc, refEqual } =
    await vi.importActual<typeof import('firebase/firestore')>(
        'firebase/firestore'
    )
const db = getFirestore(
    initializeApp({ projectId: 'firestate-test' }, 'inflight-edit')
)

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

describe.each(['document', 'collection'] as const)('%s listener', (kind) => {
    it('asks Firestore for metadata changes, so every write gets a snapshot', () => {
        setup(kind)
        expect(vi.mocked(onSnapshot).mock.calls[0]?.[1]).toEqual({
            includeMetadataChanges: true,
        })
    })
})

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

        it.each(kind === 'collection' ? [false, true] : [false])(
            'preserves a newer unsynced undo across an older ack (another doc pending: %s)',
            async (anotherPending) => {
                const {
                    sub,
                    snapshot: single,
                    update,
                    data,
                    expectWrite,
                } = setup(kind)
                const a = { f: 'A', remote: 0 }
                const b = { ...a, f: 'B' }
                const c = { ...a, f: 'C' }
                const snapshot = (value: Data, pending = false) => {
                    if (!anotherPending) return single(value, pending)
                    h.fireCollectionSnapshotPerDoc({
                        X: { data: value, meta: { hasPendingWrites: pending } },
                        Y: { data: a, meta: { hasPendingWrites: true } },
                    })
                }
                snapshot(a)
                update('B')
                const first = sub.sync()
                snapshot(b, true)
                h.resolveNextCommit()
                await first

                update('C')
                const second = sub.sync()
                update('B') // Do not sync the undo.
                snapshot(b) // Confirms B, not C.
                snapshot(c, true)
                h.resolveNextCommit()
                await second
                snapshot(c)
                expect(data().f).toBe('B')
                expect(sub.getState().isSynced).toBe(false)

                const flush = sub.sync()
                expectWrite('B')
                snapshot(b, true)
                h.resolveNextCommit()
                await flush
                snapshot(b)
                expect(sub.getState().isSynced).toBe(true)
            }
        )

        it('does not wait for rollback after local argument validation throws', async () => {
            const { sub, snapshot, edit, update, data } = setup(kind)
            snapshot({ f: 'A', remote: 0 })
            const invalid = () => {
                throw firestoreError('invalid-argument')
            }
            if (kind === 'document') {
                vi.mocked(updateDoc).mockImplementationOnce(invalid)
            } else {
                vi.mocked(writeBatch).mockReturnValueOnce({
                    update: invalid,
                } as unknown as WriteBatch)
            }
            edit({ f: [['invalid']] as unknown as string })
            await sub.sync()
            expect(sub.getState().error).toMatchObject({
                code: 'invalid-argument',
            })
            update('A')
            await sub.sync()
            expect(sub.getState().isSynced).toBe(true)
            snapshot({ f: 'remote', remote: 0 })
            expect(data().f).toBe('remote')
            await sub.sync()
            expect(h.commitCount()).toBe(0)
        })

        it('keeps the write error when a denied no-op transform loses its pending flag', async () => {
            const { sub, snapshot, edit } = setup(kind)
            const stored = { f: 'A', remote: 0, tags: ['A'] }
            snapshot(stored)
            edit({ tags: arrayUnion('A') })
            const write = sub.sync()
            snapshot(stored, true)
            h.rejectNextCommit('permission-denied')
            await write
            snapshot(stored)
            expect(sub.getState().error).toMatchObject({
                code: 'permission-denied',
            })
            expect(sub.getState().isSynced).toBe(false)
            expect(h.commitCount()).toBe(1)

            const retry = sub.sync()
            snapshot(stored, true)
            h.resolveNextCommit()
            await retry
            snapshot(stored)
            expect(sub.getState().error).toBeUndefined()
            expect(sub.getState().isSynced).toBe(true)
        })

        it('settles the kept edit with the rollback snapshot when the write fails before its echo', async () => {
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
            expect(sub.getState().error).toBeDefined()
            expect(data().f).toBe('A')
            expect(sub.getState().isSynced).toBe(false)

            // Firestore reports the rolled-back write with a snapshot.
            snapshot({ f: 'A', remote: 0 })
            expect(data().f).toBe('A')
            expect(sub.getState().isSynced).toBe(true)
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

        // A later edit is measured against the snapshot only, so it is
        // checked for the document.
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

                const stored = { f: 'A', remote: 0, tags: ['A'] }
                snapshot(stored)
                // arrayUnion of a present element changes no data. Firestore
                // still reports the write to a listener that includes
                // metadata changes: the same data, with pending writes.
                edit({ tags: arrayUnion('A') })
                const first = sub.sync()
                await h.flushMicrotasks()
                snapshot(stored, true)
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
            'does not re-send an edit back over a later remote value after a write of %s that changes no data',
            async (_, value) => {
                const { sub, snapshot, edit, data } = setup(kind)
                const stored = { f: 'A', remote: 0, ...value(1000) }

                snapshot(stored)
                // Firestore stores timestamps to the microsecond, so this
                // write leaves the stored value as it is. Its snapshot has
                // the same data, with pending writes.
                edit(value(1001))
                const first = sub.sync()
                await h.flushMicrotasks()
                snapshot(stored, true)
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
            // Firestore stores the Date as this same Timestamp, so the
            // write's snapshot has the same data, with pending writes.
            edit({ at: stored.toDate() })
            const first = sub.sync()
            await h.flushMicrotasks()
            snapshot({ f: 'A', remote: 0, at: stored }, true)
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
            // Firestore stores the instant, not the class, so the write's
            // snapshot has the same data, with pending writes.
            edit({ at: new AppTimestamp(10, 0) })
            const first = sub.sync()
            await h.flushMicrotasks()
            snapshot({ f: 'A', remote: 0, at: stored }, true)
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
            const stored = { f: 'A', remote: 0, tags: ['A'], samples: [NaN] }
            snapshot(stored)
            edit({ tags: arrayUnion('A') })
            const first = sub.sync()
            await h.flushMicrotasks()
            snapshot(stored, true)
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
    it('settles the restore with the rollback snapshot, without a write', async () => {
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
        // Firestore reports the rolled-back delete: the document is back.
        snapshot({ f: 'A', remote: 0 })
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
        const setupAdd = async () => {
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

            h.fireCollectionSnapshot({ X: { f: 'A', remote: 0 } })
            // With limit(1), Y falls outside the query, so no snapshot
            // reports its creation.
            handle().add('Y', { f: 'A', remote: 1 })
            const first = sub.sync()
            await h.flushMicrotasks()
            h.resolveNextCommit()
            await first

            // No snapshot has reported the add yet, so the undo is kept and
            // not saved.
            await store.undoManager.undo()
            await sub.sync()
            expect(h.commitCount()).toBe(1)
            expect(sub.getState().isSynced).toBe(false)
            return { sub, docs }
        }

        it('writes the removal when a snapshot shows the add', async () => {
            const { sub, docs } = await setupAdd()

            // The echo of the add. With limit(1), another client deletes X,
            // so Y enters the query.
            if (queryConstraints.length === 0) {
                h.fireCollectionSnapshot(
                    { X: { f: 'A', remote: 0 }, Y: { f: 'A', remote: 1 } },
                    { hasPendingWrites: true }
                )
            } else {
                h.fireCollectionSnapshot({ Y: { f: 'A', remote: 1 } })
            }
            expect(docs().Y).toBeUndefined()
            const second = sub.sync()
            await h.flushMicrotasks()
            expect(h.pendingCommits()[0]?.ops).toMatchObject([
                { type: 'delete', ref: { id: 'Y' } },
            ])
            h.resolveNextCommit()
            await second
        })

        it('settles the undo without a write when the next snapshot does not show the add', async () => {
            const { sub, docs } = await setupAdd()

            // Another client changes X; Y is not in this snapshot.
            h.fireCollectionSnapshot({ X: { f: 'B', remote: 0 } })
            expect(docs()).toEqual({ X: { f: 'B', remote: 0, id: 'X' } })
            expect(sub.getState().isSynced).toBe(true)
            await sub.sync()
            expect(h.commitCount()).toBe(1)
        })
    }
)

it('settles removal of an acknowledged out-of-view add without another query snapshot', async () => {
    const sub = createCollectionSubscription({
        store,
        definition: itemsDef,
        queryConstraints: [orderBy('remote'), limit(1)],
    })
    stop = sub.stop
    sub.load()
    h.fireCollectionSnapshot({ X: { f: 'A', remote: 0 } })
    const handle = sub.getHandle() as CollectionHandle<Data>
    handle.add('Y', { f: 'B', remote: 1 })
    const add = sub.sync()
    h.resolveNextCommit()
    await add
    handle.remove('Y')
    await sub.sync()
    // Firestore's initial event for the one-shot listener: all affected
    // query callbacks have run. This query got none.
    const barrier = vi.mocked(onSnapshotsInSync).mock.lastCall?.[1]
    assert(typeof barrier === 'function')
    barrier()
    expect(sub.getState().isSynced).toBe(true)
    expect(sub.getState().data).toEqual({ X: { f: 'A', remote: 0, id: 'X' } })
    await sub.sync()
    expect(h.commitCount()).toBe(1)
})

describe('collection no-op batches when the older one fails', () => {
    it.each(['before', 'after'])(
        'sends a later edit without the undone transform (revert synced %s the second snapshot)',
        async (order) => {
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
            // arrayUnion of a present element changes no data. Firestore
            // reports each batch with a snapshot that marks the written
            // document as pending.
            const reportPending = (...ids: string[]) =>
                h.fireCollectionSnapshotPerDoc(
                    Object.fromEntries(
                        ['X', 'Y', 'Z'].map((id) => [
                            id,
                            {
                                data: stored,
                                meta: { hasPendingWrites: ids.includes(id) },
                            },
                        ])
                    )
                )
            h.fireCollectionSnapshot({ X: stored, Y: stored, Z: stored })

            handle().update({ Y: { tags: arrayUnion('A') } })
            const first = sub.sync()
            await h.flushMicrotasks()
            reportPending('Y')
            handle().update({
                Y: { tags: ['A'] },
                X: { tags: arrayUnion('A') },
            })
            const second = sub.sync()
            await h.flushMicrotasks()
            expect(
                h.pendingCommits().map((commit) => commit.ops?.[0]?.ref)
            ).toMatchObject([{ id: 'Y' }, { id: 'X' }])
            if (order === 'after') reportPending('X', 'Y')
            handle().update({ X: { tags: ['A'] } })
            await sub.sync()
            if (order === 'before') {
                // Kept until the second batch's snapshot, which settles it.
                expect(sub.getState().isSynced).toBe(false)
                reportPending('X', 'Y')
            }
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
            expect(commit.ops?.[0]?.fieldArgs).toEqual([
                new FieldPath('f'),
                'B',
            ])
            h.resolveNextCommit()
            await third
        }
    )
})

describe('collection add of a path outside the collection', () => {
    it('keeps an undo of it until the next snapshot, which settles it without a write', async () => {
        const { sub, snapshot, data } = setup('collection')
        const handle = () => sub.getHandle() as CollectionHandle<Data>

        snapshot({ f: 'A', remote: 0 })
        // The id is a path, so the document lands in a subcollection that
        // this listener does not watch, and no snapshot reports it.
        handle().add('A/children/B', { f: 'A', remote: 1 })
        const first = sub.sync()
        await h.flushMicrotasks()
        h.resolveNextCommit()
        await first

        await store.undoManager.undo()
        await sub.sync()
        expect(sub.getState().isSynced).toBe(false)

        // Another client changes X.
        snapshot({ f: 'B', remote: 0 })
        expect(data().f).toBe('B')
        expect(sub.getState().isSynced).toBe(true)
        await sub.sync()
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
    it.each([0, NaN])(
        'is not sent again by autosave (submitted value: %s)',
        async (remote) => {
            useAutosave()
            const { sub, snapshot } = setup('document')

            snapshot({ f: 'A', remote: 0 })
            ;(sub.getHandle() as DocumentHandle<Data>).set({ f: 'B', remote })
            await vi.advanceTimersByTimeAsync(1000)
            expect(h.pendingCommits()[0]?.kind).toBe('set')

            // The set is already sent, so this snapshot must not schedule it
            // again; after the rejection, only an edit or sync() retries it.
            h.fireDocConfirmed(null)
            h.rejectNextCommit('permission-denied')
            await vi.advanceTimersByTimeAsync(1000)
            expect(sub.getState().error).toBeDefined()
            expect(h.commitCount()).toBe(1)
        }
    )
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

describe.each(['document', 'collection'] as const)(
    '%s restore synced before the snapshot of a write that changes no data',
    (kind) => {
        class AppTimestamp extends Timestamp {}

        it.each([
            [
                'arrayUnion of a present element',
                { tags: ['A'] },
                { tags: arrayUnion('A') },
                { tags: ['REMOTE'] },
            ],
            [
                'a timestamp finer than a microsecond',
                { at: new Timestamp(0, 1000) },
                { at: new Timestamp(0, 1001) },
                { at: new Timestamp(0, 5000) },
            ],
            [
                'the stored instant as a Date',
                { at: Timestamp.fromMillis(0) },
                { at: new Date(0) },
                { at: Timestamp.fromMillis(5000) },
            ],
            [
                'the stored instant as a Timestamp subclass',
                { at: new Timestamp(10, 0) },
                { at: new AppTimestamp(10, 0) },
                { at: new Timestamp(99, 0) },
            ],
        ] as [
            string,
            Partial<Data>,
            WithFieldValue<DeepPartial<Data>>,
            Partial<Data>,
        ][])(
            'is kept until that snapshot, then dropped without a write (%s)',
            async (_, storedValue, written, remoteValue) => {
                const { sub, snapshot, edit, data } = setup(kind)
                const stored = { f: 'A', remote: 0, ...storedValue }

                snapshot(stored)
                edit(written)
                const first = sub.sync()
                await h.flushMicrotasks()
                // sync() runs before Firestore reports the write.
                edit(storedValue as WithFieldValue<DeepPartial<Data>>)
                await sub.sync()
                expect(sub.getState().isSynced).toBe(false)

                // The write's snapshot: the same data, with pending writes.
                snapshot(stored, true)
                expect(sub.getState().isSynced).toBe(true)
                h.resolveNextCommit()
                await first
                snapshot(stored)

                // A later remote value stays, and nothing is sent.
                snapshot({ ...stored, ...remoteValue })
                await sub.sync()
                expect(data()).toMatchObject(remoteValue)
                expect(sub.getState().isSynced).toBe(true)
                expect(h.commitCount()).toBe(1)
            }
        )
    }
)

describe.each(['document', 'collection'] as const)(
    '%s reference written again with an isEqual method',
    (kind) => {
        it.each(['after', 'before', 'before echo and ack'])(
            'restores cleanly and shows a later remote reference (restore synced %s the write snapshot)',
            async (order) => {
                const { sub, snapshot, edit, data } = setup(kind)
                const stored = realDoc(db, 'targets/one')
                // The same path, so the write stores what is already there.
                const withIsEqual: DocumentReference = Object.assign(
                    realDoc(db, 'targets/one'),
                    {
                        isEqual: (other: DocumentReference) =>
                            refEqual(withIsEqual, other),
                    }
                )

                snapshot({ f: 'A', remote: 0, ref: stored })
                edit({ ref: withIsEqual })
                const first = sub.sync()
                await h.flushMicrotasks()
                const reportWrite = () =>
                    snapshot(
                        { f: 'A', remote: 0, ref: realDoc(db, 'targets/one') },
                        true
                    )
                if (order === 'after') reportWrite()
                if (order !== 'before echo and ack') {
                    h.resolveNextCommit()
                    await first
                }

                edit({ ref: stored })
                await sub.sync()
                if (order !== 'after') {
                    expect(sub.getState().isSynced).toBe(false)
                    reportWrite()
                }
                if (order === 'before echo and ack') {
                    h.resolveNextCommit()
                    await first
                }
                expect(sub.getState().isSynced).toBe(true)

                snapshot({ f: 'A', remote: 0, ref: realDoc(db, 'targets/one') })
                snapshot({ f: 'A', remote: 0, ref: realDoc(db, 'targets/two') })
                expect(data().ref?.path).toBe('targets/two')
                expect(sub.getState().isSynced).toBe(true)
                expect(h.commitCount()).toBe(1)
            }
        )
    }
)

describe.each(['document', 'collection'] as const)(
    '%s write of a value Firestore stores in another form',
    (kind) => {
        it('is not written again by autosave after its metadata snapshots', async () => {
            useAutosave()
            const { snapshot, edit } = setup(kind)
            const stored = { f: 'A', remote: 0, at: Timestamp.fromMillis(0) }

            snapshot(stored)
            // Firestore stores this Date as the same Timestamp, so the edit
            // never compares equal to a snapshot.
            edit({ at: new Date(0) })
            await vi.advanceTimersByTimeAsync(1000)
            expect(h.commitCount()).toBe(1)

            // Firestore reports the write as pending, then as confirmed.
            snapshot(stored, true)
            h.resolveNextCommit()
            await vi.advanceTimersByTimeAsync(0)
            snapshot(stored)
            await vi.advanceTimersByTimeAsync(5000)
            expect(h.commitCount()).toBe(1)
        })
    }
)

describe.each(['document', 'collection'] as const)(
    '%s write sent after the listener failed',
    (kind) => {
        it('keeps no edit back to the snapshot for it, as no snapshot can report it', async () => {
            const { sub, snapshot, update, data } = setup(kind)

            snapshot({ f: 'A', remote: 0 })
            h.fireListenerError(new Error('read denied'))
            update('B')
            const first = sub.sync()
            await h.flushMicrotasks()
            update('A')
            await sub.sync()
            expect(data().f).toBe('A')
            expect(sub.getState().isSynced).toBe(true)

            h.resolveNextCommit()
            await first
            expect(h.commitCount()).toBe(1)
        })
    }
)
