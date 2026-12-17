import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest'

vi.mock('firebase/firestore', async () => {
    const actual =
        await vi.importActual<typeof import('firebase/firestore')>(
            'firebase/firestore'
        )
    const { buildFirestoreMock } = await import('./test-harness')
    return buildFirestoreMock(actual as unknown as Record<string, unknown>)
})

import { FieldPath, Timestamp } from 'firebase/firestore'
import { createHarness, type Harness, type SnapMeta } from './test-harness'
import { createCollectionSubscription } from '../core/collection'
import { createDocumentSubscription } from '../core/document'
import { createStore, type FirestateStore } from '../core/store'
import { defineCollection, defineDocument } from '../registry/schema'

// Firestore accepts a Date but stores and returns a Timestamp, so the snapshot
// that confirms a Date edit holds the same instant in another form.

interface Data {
    at: Date | Timestamp
    name: string
}

const dateA = new Date('2026-01-01T00:00:00.123Z')
const dateB = new Date('2026-02-01T00:00:00.456Z')
const dateC = new Date('2026-03-01T00:00:00.789Z')
const A = Timestamp.fromDate(dateA)
const B = Timestamp.fromDate(dateB)
const C = Timestamp.fromDate(dateC)
/** Half a millisecond after `timestamp`: no Date can hold this instant. */
const justAfter = (timestamp: Timestamp) =>
    new Timestamp(timestamp.seconds, timestamp.nanoseconds + 500_000)

let h: Harness
let store: FirestateStore
let stop: () => void

const onPushUndo = vi.fn()

const openDocument = (autosave: number) => {
    const definition = defineDocument<Data>({
        collection: 'docs',
        id: 'X',
        autosave,
    })
    const sub = createDocumentSubscription({ store, definition, onPushUndo })
    stop = sub.stop
    sub.load()
    return {
        sub,
        snapshot: (data: Data | null, meta?: SnapMeta) =>
            h.fireDocSnapshot(data, meta),
        update: (diff: Partial<Data>) => sub.getHandle().update(diff),
        write: (data: Data) => sub.getHandle().set(data),
        data: () => sub.getState().data,
        written: () => h.pendingCommits().at(-1)?.fieldArgs,
        writtenWhole: () => h.pendingCommits().at(-1)?.data,
    }
}
const openCollection = (autosave: number) => {
    const definition = defineCollection<Data>({ path: 'docs', autosave })
    const sub = createCollectionSubscription({ store, definition, onPushUndo })
    stop = sub.stop
    sub.load()
    return {
        sub,
        snapshot: (data: Data | null, meta?: SnapMeta) =>
            h.fireCollectionSnapshot(data ? { X: data } : {}, meta),
        update: (diff: Partial<Data>) => sub.getHandle().update({ X: diff }),
        write: (data: Data) => void sub.getHandle().add('X', data),
        data: () => sub.getState().data.X,
        written: () => h.pendingCommits().at(-1)?.ops?.[0]?.fieldArgs,
        writtenWhole: () => h.pendingCommits().at(-1)?.ops?.[0]?.data,
    }
}

const flush = async () => {
    for (let i = 0; i < 5; i++) await h.flushMicrotasks()
}

beforeEach(() => {
    vi.clearAllMocks()
    // Rejected writes log their error; the assertions cover the outcome.
    vi.spyOn(console, 'error').mockImplementation(() => {})
    store = createStore({ firestore: {} as never, autosave: 0 })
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
])('%s: a Date edit that comes back as a Timestamp', (_, open) => {
    const start = (autosave = 0) => {
        const t = open(autosave)
        t.snapshot({ at: A, name: 'a' })
        return { ...t, isSynced: () => t.sub.getState().isSynced }
    }
    const sync = async (t: ReturnType<typeof start>) => {
        void t.sub.sync()
        await flush()
    }
    const acknowledge = async () => {
        h.resolveNextCommit()
        await flush()
    }

    it.each(['before', 'after'])(
        'is synced after one write when the snapshot arrives %s the result',
        async (order) => {
            const t = start()
            t.update({ at: dateB })
            expect(t.isSynced()).toBe(false)
            await sync(t)
            expect(t.written()).toEqual([new FieldPath('at'), dateB])

            if (order === 'after') await acknowledge()
            t.snapshot({ at: B, name: 'a' })
            if (order === 'before') await acknowledge()

            expect(t.isSynced()).toBe(true)
            expect(t.data()?.at).toBeInstanceOf(Timestamp)
            await sync(t)
            expect(h.commitCount()).toBe(1)

            // A later remote change still applies.
            t.snapshot({ at: C, name: 'a' })
            expect(t.data()?.at).toEqual(C)
            expect(t.isSynced()).toBe(true)
        }
    )

    it('does not send the date again with autosave on', async () => {
        vi.useFakeTimers()
        const t = start(100)
        t.update({ at: dateB })
        await vi.advanceTimersByTimeAsync(100)
        expect(h.commitCount()).toBe(1)
        t.snapshot({ at: B, name: 'a' })
        await acknowledge()

        for (let i = 0; i < 3; i++) {
            t.snapshot({ at: B, name: 'a' })
            await vi.advanceTimersByTimeAsync(1000)
        }
        expect(h.commitCount()).toBe(1)
        expect(t.isSynced()).toBe(true)
    })

    it('treats a Date equal to the stored Timestamp as no change', async () => {
        const t = start()
        const before = t.sub.getState()
        t.update({ at: dateA })
        t.write({ at: dateA, name: 'a' })
        expect(t.sub.getState()).toBe(before)
        expect(onPushUndo).not.toHaveBeenCalled()

        t.update({ at: dateA, name: 'b' })
        await sync(t)
        expect(t.written()).toEqual([new FieldPath('name'), 'b'])
    })

    it('writes a Date that differs from the stored Timestamp by less than a millisecond', async () => {
        const t = start()
        t.snapshot({ at: justAfter(A), name: 'a' })
        t.update({ at: dateA })
        expect(t.isSynced()).toBe(false)
        await sync(t)
        expect(t.written()).toEqual([new FieldPath('at'), dateA])
    })

    it.each([
        ['a Date', dateC, C],
        ['the first value', dateA, A],
        ['less than a millisecond later', justAfter(B), justAfter(B)],
    ])(
        'keeps a newer edit to %s when the older date is confirmed',
        async (_name, newer, stored) => {
            const t = start()
            t.update({ at: dateB })
            await sync(t)
            t.update({ at: newer })
            t.snapshot({ at: B, name: 'a' })
            await acknowledge()
            expect(t.data()?.at).toEqual(newer)
            expect(t.isSynced()).toBe(false)

            await sync(t)
            expect(t.written()).toEqual([new FieldPath('at'), newer])
            t.snapshot({ at: stored, name: 'a' })
            await acknowledge()
            expect(t.isSynced()).toBe(true)
            expect(h.commitCount()).toBe(2)
        }
    )

    it('shows the stored Timestamp while another edit is pending', async () => {
        const t = start()
        t.update({ at: dateB })
        await sync(t)
        t.update({ name: 'b' })
        t.snapshot({ at: B, name: 'a' })
        await acknowledge()
        expect(t.data()).toMatchObject({ at: B, name: 'b' })

        await sync(t)
        expect(t.written()).toEqual([new FieldPath('name'), 'b'])
    })

    it('creates a document that holds a Date', async () => {
        const t = start()
        t.snapshot(null)
        t.write({ at: dateB, name: 'b' })
        await sync(t)
        expect(t.writtenWhole()).toMatchObject({ at: dateB, name: 'b' })
        t.snapshot({ at: B, name: 'b' })
        await acknowledge()
        // A document creation is settled by the next sync(), without a write.
        await sync(t)
        expect(t.isSynced()).toBe(true)
        expect(h.commitCount()).toBe(1)
    })

    it('writes a rejected date again', async () => {
        const t = start()
        t.update({ at: dateB })
        await sync(t)
        t.snapshot({ at: B, name: 'a' })
        h.rejectNextCommit('permission-denied')
        await flush()
        expect(t.isSynced()).toBe(false)

        // Leave the rejected value and come back to it as a new Date.
        t.update({ at: dateC })
        t.update({ at: new Date(dateB) })
        await sync(t)
        expect(t.written()).toEqual([new FieldPath('at'), dateB])
        await acknowledge()
        t.snapshot({ at: B, name: 'a' })
        expect(t.isSynced()).toBe(true)
    })
})

// Two saves are made before the listener shows the first. The restored date
// equals the last snapshot, but the first save replaces it unless the second is
// sent too. Firestore raises both snapshots in order and delivers each before
// or after the saves settle.
describe.each([
    ['document', openDocument],
    ['collection', openCollection],
])('%s: a date restored and saved before the first snapshot', (_, open) => {
    const january = new Date('2026-01-01T00:00:00Z')
    const february = new Date('2026-02-01T00:00:00Z')

    it.each([
        ['before both saves settle', ['show', 'show', 'save', 'save']],
        ['after both saves settle', ['save', 'save', 'show', 'show']],
        ['each after its save settles', ['save', 'show', 'save', 'show']],
        ['each before its save settles', ['show', 'save', 'show', 'save']],
    ])(
        'is sent and kept when the snapshots arrive %s',
        async (_name, steps) => {
            const t = open(0)
            // What Firestore stores, and the view after each write it received.
            let stored: Data = { at: Timestamp.fromDate(january), name: 'a' }
            const views: Data[] = []
            const sync = async () => {
                const sent = h.commitCount()
                void t.sub.sync()
                await flush()
                if (h.commitCount() === sent) return
                const [field, value] = t.written() as [FieldPath, Date]
                expect(field).toEqual(new FieldPath('at'))
                views.push({ at: Timestamp.fromDate(value), name: 'a' })
            }
            t.snapshot(stored)

            t.update({ at: february })
            await sync()
            t.update({ at: new Date(january) })
            await sync()
            expect(views.map((view) => view.at)).toEqual([
                Timestamp.fromDate(february),
                Timestamp.fromDate(january),
            ])

            let shown = 0
            let saved = 0
            for (const step of steps) {
                if (step === 'show') {
                    t.snapshot({ ...views[shown++]! })
                } else {
                    h.resolveNextCommit()
                    await flush()
                    stored = views[saved++]!
                }
                // The February snapshot must not replace the restored date.
                const at = t.data()!.at
                expect(
                    at instanceof Date ? Timestamp.fromDate(at) : at
                ).toEqual(Timestamp.fromDate(january))
                expect(t.sub.getState().isSynced).toBe(shown === 2)
            }
            expect(stored.at).toEqual(Timestamp.fromDate(january))
            expect(t.data()).toMatchObject(stored)

            // Settled: neither time, a repeated snapshot nor sync() writes again.
            await new Promise((resolve) => setTimeout(resolve, 5))
            t.snapshot({ ...stored })
            await sync()
            expect(t.sub.getState().isSynced).toBe(true)
            expect(t.data()).toMatchObject(stored)
            expect(h.commitCount()).toBe(2)
        }
    )

    // Our February write has not been shown yet, so a collaborator's snapshot
    // that arrives first must not count as its snapshot. A Date must match
    // snapshots exactly, as a Timestamp does.
    it.each([
        ['Date', (date: Date) => date],
        ['Timestamp', (date: Date) => Timestamp.fromDate(date)],
    ])(
        "keeps a newer %s edit when a collaborator's snapshot arrives first",
        async (_name, form) => {
            const march = new Date('2026-03-01T00:00:00Z')
            const t = open(0)
            t.snapshot({ at: Timestamp.fromDate(january), name: 'a' })
            t.update({ at: form(february) })
            void t.sub.sync()
            await flush()
            t.update({ at: form(march) })

            // Raised by the other user before our write.
            t.snapshot(
                { at: Timestamp.fromDate(march), name: 'a' },
                { raisedBy: 'other' }
            )
            t.snapshot({ at: Timestamp.fromDate(february), name: 'a' })
            expect(t.sub.getState().isSynced).toBe(false)
            void t.sub.sync()
            await flush()
            expect(t.written()).toEqual([new FieldPath('at'), form(march)])

            t.snapshot({ at: Timestamp.fromDate(march), name: 'a' })
            h.resolveNextCommit()
            h.resolveNextCommit()
            await flush()
            expect(t.data()?.at).toEqual(Timestamp.fromDate(march))
            expect(t.sub.getState().isSynced).toBe(true)
            expect(h.commitCount()).toBe(2)
        }
    )
})
