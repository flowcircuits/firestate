/**
 * Two overlapping writes, in every order this suite models: both writes are
 * in flight, then the user undoes zero, one, or two edits (with or without a
 * sync() after the undo), the writes resolve or reject in submission order
 * (Firestore completes writes in order), and the first snapshot that shows
 * the writes arrives before the undo, after it, between the results, or after
 * both. After that sync, a redo and an undo can make a fresh edit that no
 * sync() has seen. A small server model applies the writes that succeed. As in
 * Firestore, each change of the local view (the server with the still-pending
 * writes applied) raises one snapshot, in order; until the case's timing they
 * wait in a queue, as late echoes do. Each order runs twice: once with only
 * these data snapshots, and once with a snapshot for each change of
 * hasPendingWrites as well, which is what Firestate's listeners receive with
 * includeMetadataChanges. At the end the test syncs and confirms
 * until nothing is left to send. Every case must then be synced and show what
 * the server holds, and the server must hold the user's last edit, or, where
 * a known limitation below applies, exactly what the two writes' results
 * produce.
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
    // A redo and an undo after that sync: a fresh edit no sync() has seen.
    freshEdit: boolean
    outcomes: [Outcome, Outcome]
    timing: Timing
    // Also raise a snapshot when only hasPendingWrites changes, as Firestore
    // does for a listener that includes metadata changes.
    metadata: boolean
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
    const undoModes: [number, boolean, boolean][] = [[0, false, false]]
    for (let undos = 1; undos <= (pair === 'delete,delete' ? 1 : 2); undos++) {
        undoModes.push(
            [undos, false, false],
            [undos, true, false],
            [undos, true, true]
        )
    }
    return undoModes.flatMap(([undos, syncAfterUndo, freshEdit]) =>
        outcomes.flatMap((first) =>
            outcomes.flatMap((second) =>
                timings.flatMap((timing) =>
                    [false, true].map(
                        (metadata): Case => ({
                            kind,
                            pair,
                            undos,
                            syncAfterUndo,
                            freshEdit,
                            outcomes: [first, second],
                            timing,
                            metadata,
                        })
                    )
                )
            )
        )
    )
})

const name = (c: Case): string =>
    `${c.kind} ${c.pair}, ${c.undos} undo(s)${c.syncAfterUndo ? ' + sync' : ''}${c.freshEdit ? ' + redo/undo' : ''}, ${c.outcomes.join('/')}, first snapshot ${c.timing}${c.metadata ? ', metadata snapshots' : ''}`

// Cases where the user's last edit is lost, as on master. In these the
// server must end with exactly what the two writes' results produce. A failed
// write keeps its payload for Firestore's rollback snapshot, so the first
// write's late snapshot still rebases an undo after the second write fails.
const knownLimitation = (c: Case): string | undefined => {
    const results = c.outcomes.join('/')
    if (c.undos === 0 && c.outcomes[1] === 'reject') {
        return 'Firestore rolls back a rejected write after its echo showed it'
    }
    if (
        c.undos === 1 &&
        !c.syncAfterUndo &&
        c.pair !== 'delete,delete' &&
        c.timing !== 'before the undo'
    ) {
        return "the first write's queued snapshot matches the undo and consumes the marker before the second write's echo"
    }
    if (
        c.pair === 'update,delete' &&
        c.undos === 2 &&
        c.timing !== 'before the undo' &&
        results !== 'reject/reject'
    ) {
        return "the delete's own echo is taken as a remote delete, which wins over the field undo"
    }
    return undefined
}

// The fields an update sets. The model knows only f and remote, so any other
// field fails the test instead of being ignored.
const updatedFields = (args: unknown[] = []): Partial<Data> => {
    const fields: Partial<Data> = {}
    for (let i = 0; i < args.length; i += 2) {
        const path = args[i] as FieldPath
        if (path.isEqual(new FieldPath('f'))) fields.f = args[i + 1] as string
        else if (path.isEqual(new FieldPath('remote'))) {
            fields.remote = args[i + 1] as number
        } else throw new Error('The model cannot apply this update field')
    }
    return fields
}

// The stored value after a commit, or 'fail' when Firestore rejects it (an
// update of a missing document). A set keeps its whole payload, without the
// id a collection adds.
const apply = (stored: Stored, commit: CommitRecord): Stored | 'fail' => {
    const ops = commit.ops ?? [
        { type: commit.kind, data: commit.data, fieldArgs: commit.fieldArgs },
    ]
    let next = stored
    for (const op of ops) {
        if (op.type === 'delete') {
            next = null
        } else if (op.type === 'set') {
            const { id: _id, ...fields } = op.data as Record<string, unknown>
            next = fields as unknown as Data
        } else if (next === null) {
            return 'fail'
        } else {
            next = { ...next, ...updatedFields(op.fieldArgs) }
        }
    }
    return next
}

// The whole stored value, without the id a collection adds to each document.
const describeStored = (stored: Stored | Record<string, unknown>): string => {
    if (stored === null) return 'deleted'
    const { id: _id, ...fields } = stored as Record<string, unknown>
    return JSON.stringify(
        Object.fromEntries(
            Object.entries(fields).sort(([a], [b]) => a.localeCompare(b))
        )
    )
}

// What the server holds after the two writes' results alone.
const resultsOnly = (c: Case): string => {
    const writes: Stored[] =
        c.pair === 'update,update'
            ? [
                  { f: 'B', remote: 0 },
                  { f: 'C', remote: 0 },
              ]
            : c.pair === 'update,delete'
              ? [{ f: 'B', remote: 0 }, null]
              : [null, null]
    return describeStored(
        writes.reduce<Stored>(
            (stored, write, i) =>
                c.outcomes[i] === 'resolve' ? write : stored,
            { f: 'A', remote: 0 }
        )
    )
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
    // Firestore raises a snapshot for each change of its local view and
    // delivers them in order. Until the case's timing they wait in a queue,
    // as late echoes do.
    const queue: { shown: Stored; hasPendingWrites: boolean }[] = []
    let lastKey = JSON.stringify(
        c.metadata ? { shown: server, hasPendingWrites: false } : server
    )
    let live = false
    const drain = () => {
        live = true
        for (const { shown, hasPendingWrites } of queue.splice(0)) {
            if (c.kind === 'document') {
                h.fireDocSnapshot(shown, { hasPendingWrites })
            } else {
                h.fireCollectionSnapshot(shown ? { X: shown } : {}, {
                    hasPendingWrites,
                })
            }
        }
    }
    const record = () => {
        const shown = view()
        // A deleted document has no pending writes of its own in the view.
        const hasPendingWrites = shown !== null && h.pendingCommits().length > 0
        const key = JSON.stringify(
            c.metadata ? { shown, hasPendingWrites } : shown
        )
        if (key === lastKey) return
        lastKey = key
        queue.push({ shown, hasPendingWrites })
        if (live) drain()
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
        record()
    }
    const sync = async () => {
        void sub.sync()
        await h.flushMicrotasks()
        record()
    }
    const update = (f: string) => {
        if (c.kind === 'document') {
            ;(sub.getHandle() as DocumentHandle<Data>).update({ f })
        } else {
            ;(sub.getHandle() as CollectionHandle<Data>).update({ X: { f } })
        }
    }
    const remove = () => (sub.getHandle() as DocumentHandle<Data>).delete()

    if (c.kind === 'document') h.fireDocConfirmed(server)
    else h.fireCollectionSnapshot({ X: server })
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

    if (c.timing === 'before the undo') drain()
    for (let i = 0; i < c.undos; i++) {
        await store.undoManager.undo()
        edits.pop()
    }
    if (c.syncAfterUndo) await sync()
    if (c.freshEdit) {
        await store.undoManager.redo()
        await store.undoManager.undo()
    }
    if (c.timing === 'before the results') drain()
    await finish(c.outcomes[0])
    if (c.timing === 'between') drain()
    await finish(c.outcomes[1])
    drain()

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
        server: describeStored(server),
        shown: describeStored(shown ?? null),
        intent: describeStored(edits[edits.length - 1] ?? null),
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
        expect(result.server).toBe(
            knownLimitation(c) === undefined ? result.intent : resultsOnly(c)
        )
    })
})
