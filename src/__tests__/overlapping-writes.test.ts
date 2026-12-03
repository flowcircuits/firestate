/**
 * Two overlapping writes, in every order this suite models: both writes are
 * in flight, then the user undoes zero, one, or two edits (with or without a
 * sync() after the undo), the writes resolve or reject in submission order
 * (Firestore completes writes in order), and the first snapshot that shows
 * the writes arrives before the undo, after it, between the results, or after
 * both. A small server model applies the writes that succeed. Each snapshot
 * shows the server with the still-pending writes applied, as Firestore's local
 * view does, and later snapshots arrive whenever that view changes. At the end
 * the test syncs and confirms until nothing is left to send. Every case must
 * then show what the server holds, be synced, and, unless a known limitation
 * below applies, hold the user's last edit.
 */
import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest'

vi.mock('firebase/firestore', async () => {
    const actual =
        await vi.importActual<typeof import('firebase/firestore')>(
            'firebase/firestore'
        )
    const { buildFirestoreMock } = await import('./test-harness')
    return buildFirestoreMock(actual as unknown as Record<string, unknown>)
})

import { FieldPath } from 'firebase/firestore'
import type { CollectionHandle, DocumentHandle, UpdateOptions } from '../types'
import { createHarness, type CommitRecord, type Harness } from './test-harness'
import { createCollectionSubscription } from '../core/collection'
import { createDocumentSubscription } from '../core/document'
import { defineCollection, defineDocument } from '../registry/schema'
import { createStore, type FirestateStore } from '../core/store'

interface Data {
    f: string
    remote: number
}

type Stored = Data | null
type Kind = 'document' | 'collection'
type Pair = 'update,update' | 'update,delete' | 'delete,delete'
type Outcome = 'resolve' | 'reject'
type Timing = 'before the undo' | 'before the results' | 'between' | 'after'

interface Case {
    kind: Kind
    pair: Pair
    undos: number
    syncAfterUndo: boolean
    outcomes: [Outcome, Outcome]
    timing: Timing
}

const pairs: [Kind, Pair][] = [
    ['document', 'update,update'],
    ['document', 'update,delete'],
    ['document', 'delete,delete'],
    ['collection', 'update,update'],
]
const outcomes: Outcome[] = ['resolve', 'reject']
const timings: Timing[] = [
    'before the undo',
    'before the results',
    'between',
    'after',
]

const cases: Case[] = pairs.flatMap(([kind, pair]) => {
    const undoModes: [number, boolean][] = [[0, false]]
    for (let undos = 1; undos <= (pair === 'delete,delete' ? 1 : 2); undos++) {
        undoModes.push([undos, false], [undos, true])
    }
    return undoModes.flatMap(([undos, syncAfterUndo]) =>
        outcomes.flatMap((first) =>
            outcomes.flatMap((second) =>
                timings.map(
                    (timing): Case => ({
                        kind,
                        pair,
                        undos,
                        syncAfterUndo,
                        outcomes: [first, second],
                        timing,
                    })
                )
            )
        )
    )
})

const name = (c: Case): string =>
    `${c.kind} ${c.pair}, ${c.undos} undo(s)${c.syncAfterUndo ? ' + sync' : ''}, ${c.outcomes.join('/')}, first snapshot ${c.timing}`

// Outcomes this suite does not require. Each is the same on master.
const knownLimitation = (c: Case): string | undefined => {
    const results = c.outcomes.join('/')
    if (c.undos === 0 && c.outcomes[1] === 'reject' && c.timing !== 'after') {
        return 'Firestore rolls back a rejected write that a snapshot already showed'
    }
    if (
        c.pair === 'update,update' &&
        c.undos === 2 &&
        results === 'resolve/reject' &&
        c.timing === 'after'
    ) {
        return 'when the second write fails, the single in-flight marker cannot fall back to the first, which succeeded'
    }
    if (
        c.pair === 'update,delete' &&
        c.undos === 2 &&
        c.timing !== 'before the undo' &&
        results !== 'reject/reject'
    ) {
        return "the document's own delete is taken as a remote delete over the field undo"
    }
    if (
        c.pair === 'delete,delete' &&
        c.syncAfterUndo &&
        results === 'resolve/reject' &&
        c.timing === 'after'
    ) {
        return 'the held restore is dropped with the failed second delete, although the first delete succeeded'
    }
    return undefined
}

const fieldValue = (args: unknown[] | undefined): string | undefined => {
    for (let i = 0; i < (args?.length ?? 0); i += 2) {
        if ((args?.[i] as FieldPath).isEqual(new FieldPath('f'))) {
            return args?.[i + 1] as string
        }
    }
    return undefined
}

// The stored value after a commit, or 'fail' when Firestore rejects it (an
// update of a missing document).
const apply = (stored: Stored, commit: CommitRecord): Stored | 'fail' => {
    const ops = commit.ops ?? [
        { type: commit.kind, data: commit.data, fieldArgs: commit.fieldArgs },
    ]
    let next = stored
    for (const op of ops) {
        if (op.type === 'delete') {
            next = null
        } else if (op.type === 'set') {
            const data = op.data as Data
            next = { f: data.f, remote: data.remote }
        } else if (next === null) {
            return 'fail'
        } else {
            next = { ...next, f: fieldValue(op.fieldArgs) ?? next.f }
        }
    }
    return next
}

let store: FirestateStore
let h: Harness
let stop: () => void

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

const run = async (c: Case) => {
    const push = (
        undo: () => void,
        redo: () => void,
        options?: UpdateOptions
    ) => store.undoManager.push({ undo, redo, groupId: options?.undoGroupId })
    const sub =
        c.kind === 'document'
            ? createDocumentSubscription({
                  store,
                  definition: defineDocument<Data>({
                      collection: 'docs',
                      id: 'd1',
                  }),
                  onPushUndo: push,
              })
            : createCollectionSubscription({
                  store,
                  definition: defineCollection<Data>({ path: 'items' }),
                  onPushUndo: push,
              })
    stop = sub.stop
    sub.load()

    let server: Stored = { f: 'A', remote: 0 }
    const view = (): Stored =>
        h.pendingCommits().reduce<Stored>((shown, commit) => {
            const next = apply(shown, commit)
            return next === 'fail' ? shown : next
        }, server)
    let shownKey: string | undefined
    let live = false
    const deliver = (force = false) => {
        const shown = view()
        const key = JSON.stringify(shown)
        if (!force && key === shownKey) return
        shownKey = key
        const meta = { hasPendingWrites: h.pendingCommits().length > 0 }
        if (c.kind === 'document') h.fireDocSnapshot(shown, meta)
        else h.fireCollectionSnapshot(shown ? { X: shown } : {}, meta)
    }
    const finish = async (outcome: Outcome) => {
        const [commit] = h.pendingCommits()
        if (!commit) throw new Error('No pending write')
        const next = outcome === 'resolve' ? apply(server, commit) : 'fail'
        if (next === 'fail') {
            h.rejectNextCommit(
                outcome === 'reject' ? 'permission-denied' : 'not-found'
            )
        } else {
            server = next
            h.resolveNextCommit()
        }
        await h.flushMicrotasks()
        if (live) deliver()
    }
    const sync = async () => {
        void sub.sync()
        await h.flushMicrotasks()
    }
    const update = (f: string) => {
        if (c.kind === 'document') {
            ;(sub.getHandle() as DocumentHandle<Data>).update({ f })
        } else {
            ;(sub.getHandle() as CollectionHandle<Data>).update({ X: { f } })
        }
    }
    const remove = () => (sub.getHandle() as DocumentHandle<Data>).delete()

    deliver(true)
    const edits: Stored[] = [{ f: 'A', remote: 0 }]
    if (c.pair === 'delete,delete') {
        remove()
        edits.push(null)
        await sync()
        await sync()
    } else {
        update('B')
        edits.push({ f: 'B', remote: 0 })
        await sync()
        if (c.pair === 'update,update') {
            update('C')
            edits.push({ f: 'C', remote: 0 })
        } else {
            remove()
            edits.push(null)
        }
        await sync()
    }
    expect(h.pendingCommits()).toHaveLength(2)

    if (c.timing === 'before the undo') {
        live = true
        deliver()
    }
    for (let i = 0; i < c.undos; i++) {
        await store.undoManager.undo()
        edits.pop()
    }
    if (c.syncAfterUndo) await sync()
    if (c.timing === 'before the results') {
        live = true
        deliver()
    }
    await finish(c.outcomes[0])
    if (c.timing === 'between') {
        live = true
        deliver()
    }
    await finish(c.outcomes[1])
    live = true
    deliver()

    // Send and confirm until nothing is left to send.
    for (let round = 0; round < 5; round++) {
        while (h.pendingCommits().length) await finish('resolve')
        await sync()
        if (!h.pendingCommits().length) break
    }

    const data = sub.getState().data
    const shown =
        c.kind === 'document'
            ? (data as Data | undefined)
            : (data as Record<string, Data>).X
    return {
        server: server?.f ?? 'deleted',
        shown: shown?.f ?? 'deleted',
        intent: edits[edits.length - 1]?.f ?? 'deleted',
        isSynced: sub.getState().isSynced,
        pending: h.pendingCommits().length,
    }
}

describe('two overlapping writes', () => {
    it.each(cases.map((c) => [name(c), c] as const))('%s', async (_, c) => {
        const result = await run(c)
        expect(result.pending).toBe(0)
        expect(result.isSynced).toBe(true)
        expect(result.shown).toBe(result.server)
        if (knownLimitation(c) === undefined) {
            expect(result.server).toBe(result.intent)
        }
    })
})
