/**
 * Test-only model of how the Firestore SDK orders its work. Three things advance
 * on their own:
 *
 * - **Operations.** Writes, in-sync listeners, server events, and write results
 *   wait in one queue, and the SDK runs them one at a time. An operation that
 *   changes the listener's view raises a snapshot.
 * - **Deliveries.** Raised snapshots and in-sync events reach the app later, in
 *   the order they were raised.
 * - **App timers.** `setTimeout` calls of Firestate. They can run at any point
 *   between the others, so nothing may depend on when they do.
 *
 * The test file must mock `firebase/firestore` with `buildFirestoreMock`, and
 * call `installAppTimers` before each test.
 */
import { assert, expect, vi } from 'vitest'
import { FieldPath, increment } from 'firebase/firestore'
import {
    installModel,
    type BatchOp,
    type CommitRecord,
    type Harness,
} from './test-harness'
import { createCollectionSubscription } from '../core/collection'
import { createDocumentSubscription } from '../core/document'
import type { FirestateStore } from '../core/store'
import { defineCollection, defineDocument } from '../registry/schema'

let timers: (() => void)[] = []

/** Replace `setTimeout`, so that a test decides when the app's timers run. */
export const installAppTimers = () => {
    timers = []
    vi.stubGlobal('setTimeout', (callback: () => void) => {
        timers.push(callback)
        return callback
    })
    vi.stubGlobal('clearTimeout', (callback: () => void) => {
        timers = timers.filter((other) => other !== callback)
    })
}

export const uninstallAppTimers = () => vi.unstubAllGlobals()

/** Run every app timer, and those they start, whatever their delay. */
export const runAppTimers = () => {
    while (timers.length) timers.shift()!()
}

export type Docs<T extends object = Record<string, unknown>> = Record<string, T>

export const opsOf = (commit: CommitRecord): BatchOp[] =>
    commit.ops ?? [{ ...commit, type: commit.kind } as BatchOp]

export const idOf = (op: BatchOp) => (op.ref as { id: string }).id

/** The changed fields of an update. Every field has a one-letter name. */
export const fieldsOf = (op: BatchOp): Record<string, unknown> => {
    const fields: Record<string, unknown> = {}
    const args = op.fieldArgs ?? []
    for (let i = 0; i < args.length; i += 2) {
        const name = ['f', 'g'].find((key) =>
            (args[i] as FieldPath).isEqual(new FieldPath(key))
        )
        if (name) fields[name] = args[i + 1]
    }
    return fields
}

/** The documents after `commit`, or undefined when an update has no target. */
const apply = (docs: Docs, commit: CommitRecord): Docs | undefined => {
    const next = { ...docs }
    for (const op of opsOf(commit)) {
        const id = idOf(op)
        if (op.type === 'delete') {
            delete next[id]
        } else if (op.type === 'set') {
            const { id: _, ...data } = op.data as Record<string, unknown>
            next[id] = data
        } else {
            const doc = next[id]
            if (!doc) return undefined
            const changed: Record<string, unknown> = { ...doc }
            for (const [name, value] of Object.entries(fieldsOf(op))) {
                const isIncrement = (
                    value as { isEqual?: (other: unknown) => boolean } | null
                )?.isEqual?.(increment(1))
                changed[name] = isIncrement ? Number(doc[name]) + 1 : value
            }
            next[id] = changed
        }
    }
    return next
}

const keyOf = (docs: Docs) =>
    JSON.stringify(
        Object.entries(docs)
            .map(([id, doc]) => [id, Object.entries(doc).sort()])
            .sort()
    )

/** A server, and the SDK of one client that listens to it. */
export const createFirestoreModel = (
    h: Harness,
    initial: Docs,
    fire: (docs: Docs) => void
) => {
    let server = initial
    // What the client knows of the server, and its writes on top of that.
    let cache = initial
    let overlay: CommitRecord[] = []
    let undecided: CommitRecord[] = []
    let lastView = keyOf(initial)
    const operations: (() => Promise<void> | void)[] = []
    const deliveries: { snapshot?: Docs; run: () => void }[] = []

    const raise = () => {
        const view = overlay.reduce((docs, c) => apply(docs, c) ?? docs, cache)
        if (keyOf(view) === lastView) return
        lastView = keyOf(view)
        deliveries.push({ snapshot: view, run: () => fire(view) })
    }
    const flush = async () => {
        for (let i = 0; i < 6; i++) await h.flushMicrotasks()
    }

    installModel({
        onFence: (callback) =>
            operations.push(() => {
                deliveries.push({ run: callback })
            }),
        onCommit: (commit) =>
            operations.push(() => {
                overlay.push(commit)
                undecided.push(commit)
                raise()
            }),
    })

    // The SDK settles the promise first, and raises the snapshot after that in
    // the same operation.
    const decide = (accepts: boolean) => {
        const commit = undecided.shift()
        if (!commit) return
        const next = accepts ? apply(server, commit) : undefined
        if (next) server = next
        const known = server
        operations.push(async () => {
            overlay = overlay.filter((other) => other !== commit)
            cache = known
            if (next) commit.deferred.resolve()
            else
                commit.deferred.reject(
                    Object.assign(new Error('rejected'), {
                        code: accepts ? 'not-found' : 'permission-denied',
                    })
                )
            await flush()
            raise()
        })
    }

    const model = {
        server: () => server,
        flush,
        /** The server accepts the oldest write. It fails an update of a missing document. */
        accept: () => decide(true),
        reject: () => decide(false),
        /** Another client changes the server. */
        remote: (change: (docs: Docs) => Docs) => {
            server = change(server)
            const known = server
            operations.push(() => {
                cache = known
                raise()
            })
        },
        hasDeliveries: () => deliveries.length > 0,
        /** Whether a write that is not settled deletes or creates `id`. */
        isReplacing: (id: string) =>
            h
                .pendingCommits()
                .some((commit) =>
                    opsOf(commit).some(
                        (op) => op.type !== 'update' && idOf(op) === id
                    )
                ),
        runOperation: async () => {
            await operations.shift()?.()
            await flush()
        },
        runOperations: async () => {
            while (operations.length) await model.runOperation()
        },
        /** Deliver one snapshot or in-sync event. */
        deliver: () => deliveries.shift()?.run(),
        /** Deliver events up to the oldest snapshot, and return it. */
        deliverSnapshot: (): Docs | undefined => {
            if (!deliveries.some(({ snapshot }) => snapshot)) return undefined
            for (;;) {
                const { snapshot, run } = deliveries.shift()!
                run()
                if (snapshot) return snapshot
            }
        },
        /** Run and deliver everything, and let the server accept every write. */
        settle: async () => {
            do {
                model.accept()
                await model.runOperations()
                while (deliveries.length) model.deliver()
                runAppTimers()
                await flush()
            } while (operations.length || deliveries.length || undecided.length)
        },
    }
    return model
}

export interface Data {
    f: string
    g: number
}

/** `A0` for `{ f: 'A', g: 0 }`, `-` for a missing document. */
const show = (doc: object | undefined) =>
    doc ? `${(doc as Data).f}${(doc as Data).g}` : '-'

/** What a write sends: changed fields, `set A0`, or `delete`. */
const describeWrite = (commit: CommitRecord) => {
    const [op] = opsOf(commit)
    assert(op)
    if (op.type === 'delete') return 'delete'
    if (op.type === 'set') return `set ${show(op.data as Data)}`
    return fieldsOf(op) as Partial<Data>
}

/**
 * One document `X`, read through a document or a collection subscription. The
 * steps write down the exact order of events. Each one lets the SDK run its
 * operations at once, unless the test called `hold()`.
 */
export const openModel = (
    kind: 'document' | 'collection',
    store: FirestateStore,
    h: Harness
) => {
    const options = {
        store,
        onPushUndo: (undo: () => void, redo: () => void) =>
            store.undoManager.push({ undo, redo }),
    }
    const sub =
        kind === 'document'
            ? createDocumentSubscription({
                  ...options,
                  definition: defineDocument<Data>({
                      collection: 'docs',
                      id: 'X',
                  }),
              })
            : createCollectionSubscription({
                  ...options,
                  definition: defineCollection<Data>({ path: 'docs' }),
              })
    sub.load()

    const initial: Docs = { X: { f: 'A', g: 0 } }
    const fire = (docs: Docs) =>
        kind === 'document'
            ? h.fireDocSnapshot(docs.X ?? null)
            : h.fireCollectionSnapshot(docs)
    const model = createFirestoreModel(h, initial, fire)
    fire(initial)

    let isHeld = false
    const run = async () => {
        await model.flush()
        if (!isHeld) await model.runOperations()
    }
    const state = () => {
        const { data, isSynced, error } = sub.getState()
        const doc =
            kind === 'document' ? data : (data as Record<string, Data>).X
        return { view: show(doc), isSynced, hasError: error !== undefined }
    }

    const steps = {
        edit: (diff: Partial<Data>) => {
            const handle = sub.getHandle() as { update: (diff: object) => void }
            handle.update(kind === 'document' ? diff : { X: diff })
        },
        remove: () => {
            const handle = sub.getHandle()
            if ('remove' in handle) handle.remove('X')
            else handle.delete()
        },
        /** Create the document explicitly, which is not an undo of a delete. */
        create: (data: Data) => {
            const handle = sub.getHandle()
            if ('add' in handle) handle.add('X', data)
            else handle.set(data)
        },
        undo: () => store.undoManager.undo(),
        redo: () => store.undoManager.redo(),
        /** Returns what the write sends, or undefined when nothing is sent. */
        save: async () => {
            const count = h.commitCount()
            void sub.sync()
            await run()
            const write = h.pendingCommits().at(-1)
            return h.commitCount() > count && write
                ? describeWrite(write)
                : undefined
        },
        accept: async () => {
            model.accept()
            await run()
        },
        reject: async () => {
            model.reject()
            await run()
        },
        /** Another client changes or deletes the document. */
        remoteEdit: async (diff: Partial<Data>) => {
            model.remote((docs) => ({ ...docs, X: { ...docs.X, ...diff } }))
            await run()
        },
        remoteDelete: async () => {
            model.remote(({ X: _, ...docs }) => docs)
            await run()
        },
        /** From now on the SDK does not run its operations. */
        hold: () => {
            isHeld = true
        },
        /** Run the operations that waited. */
        release: async () => {
            isHeld = false
            await run()
        },
        /** Deliver the oldest raised snapshot, which must show `expected`. */
        deliver: (expected: string) => {
            const docs = model.deliverSnapshot()
            expect(docs ? show(docs.X) : 'none').toBe(expected)
        },
        /** Deliver every snapshot and in-sync event that was raised. */
        deliverAll: () => {
            while (model.hasDeliveries()) model.deliver()
        },
        runAppTimers,
    }
    /** Accept and deliver all that is left, and save until nothing is sent. */
    const finish = async () => {
        isHeld = false
        for (let round = 0; round < 10; round++) {
            await model.settle()
            if (!(await steps.save())) break
        }
        return { ...state(), server: show(model.server().X) }
    }
    return {
        ...steps,
        state,
        finish,
        /** Accept and deliver all that is left, without another save. */
        settle: model.settle,
        server: () => show(model.server().X),
        load: sub.load,
        /** The views a subscriber gets through its callback. */
        watch: () => {
            const views: string[] = []
            sub.subscribe(() => views.push(state().view))
            return views
        },
        stop: sub.stop,
        /** Whether the Firestore listener is still attached. */
        isListening: () => h.isListening(),
    }
}
